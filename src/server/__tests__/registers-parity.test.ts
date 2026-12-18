import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Role } from "@/auth/permissions";
import { StoreDB } from "@/db/local/db";
import { notePatientViewer, resetPatientViewer } from "@/db/local/rx-patients";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { loadProfit, loadRegister } from "@/reports/registers-local";
import { pullAll } from "@/sync/engine";
import type { SyncTransport } from "@/sync/transport";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { runOnlineCommand } from "../online-commands";
import { serverProfit, serverRegister } from "../pharmacy-reports";
import { handlePull } from "../sync/pull";

vi.mock("server-only", () => ({}));

/**
 * The pharmacy registers and profit report give the same rows online (the server's records) and
 * offline (the device's copy after a pull), for every register and both profit groupings (plan §10:
 * "a parity test per report"). The shop sells, takes back, cancels, writes off and moves stock, so
 * the controlled register's running balance covers every kind of movement.
 */

const TZ = "Asia/Dhaka";
const RANGE = { from: "2020-01-01", to: "2035-12-31" };

let mongo: TestMongo;
let storeId: string;
let owner: string;
let device: StoreDB;
let med: string;
let other: string;

const actor = (role: Role = "owner") => ({
  id: owner,
  role,
  storeId,
  deviceId: "parity-device",
});
const run = async (type: string, input: unknown) => {
  const result = await runOnlineCommand(mongo, actor(), {
    operationId: randomUUID(),
    type,
    input,
  });
  expect(result, type).toMatchObject({ ok: true });
  return result;
};

const strip = (productId: string, name: string, qty = 1000) => ({
  productId,
  productName: name,
  productNameBn: "",
  unit: "strip",
  factor: 10,
  qty,
  listPrice: 15_000,
  unitPrice: 15_000,
  unitCost: 0,
  discount: 0,
});

async function medicine(name: string, company: string, rxClass: string) {
  const id = randomUUID();
  await run("medicine.create", {
    product: {
      id,
      name,
      unit: "tab",
      purchasePrice: 1000,
      sellingPrice: 1500,
      packs: [{ unit: "strip", base: 10 }],
      mrp: 15_000,
      mrpPer: 10,
      sku: name.toUpperCase().replace(/\W/g, ""),
    },
    pharmacy: { catalogId: null, generic: name, company, rxClass },
  });
  const batch = batchIdFor(
    storeId,
    id,
    batchIdentity({ batchNo: `${name}-B1`, expiry: "2028-01-31" }),
  );
  await run("purchase.create", {
    id: randomUUID(),
    supplierId: null,
    supplierName: "Depot",
    invoiceRef: `INV-${name}`,
    date: "2026-10-02",
    lines: [
      {
        productId: id,
        productName: name,
        productNameBn: "",
        unit: "strip",
        factor: 10,
        qty: 5000,
        discount: 0,
        unitCost: 10_000,
        freeQty: 1000,
        batchNo: `${name}-B1`,
        expiry: "2028-01-31",
        mrp: 15_000,
        mrpPer: 10,
        batchId: batch,
      },
    ],
    discount: 0,
    paid: 50_000,
    paymentMethod: "cash",
  });
  return { id, batch };
}

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Parity pharmacy");
  owner = await mongo.seedUser(storeId, "owner");

  const a = await medicine("Amoxil", "Square", "antibiotic");
  const b = await medicine("Napa", "Beximco", "otc");
  med = a.id;
  other = b.id;

  const withRx = randomUUID();
  await run("sale.create", {
    id: withRx,
    lines: [strip(med, "Amoxil"), strip(other, "Napa", 2000)],
    tendered: 45_000,
    discount: 1000,
    rx: {
      patient: { name: "Rahim Uddin", age: 54 },
      doctor: { name: "Dr. Karim", regNo: "A-1" },
    },
  });
  const plain = randomUUID();
  await run("sale.create", {
    id: plain,
    lines: [strip(med, "Amoxil", 2000)],
    tendered: 30_000,
  });
  await run("saleReturn.create", {
    id: randomUUID(),
    saleId: plain,
    lines: [
      {
        itemIndex: 0,
        productId: med,
        productName: "Amoxil",
        unit: "tab",
        qty: 3000,
        factor: 1,
        qtyBase: 3000,
        unitPrice: 0,
      },
    ],
  });
  const cancelled = randomUUID();
  await run("sale.create", {
    id: cancelled,
    lines: [strip(med, "Amoxil")],
    tendered: 15_000,
    rx: { patient: { name: "Karima" }, doctor: { name: "Dr. Rob" } },
  });
  await run("sale.void", { saleId: cancelled, reason: "mistake" });
  const adjust = randomUUID();
  await run("stock.adjust", {
    id: adjust,
    productId: med,
    movementId: `${adjust}:m0`,
    type: "damage",
    qtyDelta: -1000,
    note: "",
    batchId: a.batch,
    reason: "damaged",
  });
  await run("batch.transfer", {
    id: randomUUID(),
    productId: med,
    fromBatchId: a.batch,
    toBatchId: null,
    qty: 2000,
  });

  // The device downloads the shop, as an owner's would (patients included).
  device = new StoreDB(`parity-${randomUUID()}`);
  const transport: SyncTransport = {
    push: () => {
      throw new Error("nothing to push");
    },
    pull: (cursor, limit) =>
      handlePull(mongo.db, storeId, cursor, limit, "9.9.9", {
        canSeePatients: async () => true,
      }),
  };
  // (The owner is working on it: the device keeps what it pulls with patients.)
  notePatientViewer(true);
  await pullAll(device, transport);
}, 120_000);

afterAll(async () => {
  resetPatientViewer();
  device?.close();
  await mongo?.stop();
});

const viewer = (canSeePatients = true) => ({
  storeId,
  canSeeCost: true,
  canSeePatients,
  timeZone: TZ,
});

describe("registers: online and offline give the same rows", () => {
  for (const kind of [
    "antibiotic",
    "dispensing",
    "controlled",
    "purchase",
  ] as const)
    it(kind, async () => {
      const params = {
        kind,
        ...RANGE,
        ...(kind === "controlled" ? { productId: med } : {}),
      };
      const server = await serverRegister(mongo.db, viewer(), params);
      const local = await loadRegister(device, params, TZ, {
        canSeePatients: true,
      });
      expect(server.rows.length).toBeGreaterThan(0);
      expect(local).toEqual(server);
    });

  it("without patients for someone who may not see them", async () => {
    const params = { kind: "dispensing" as const, ...RANGE };
    const server = await serverRegister(mongo.db, viewer(false), params);
    const local = await loadRegister(device, params, TZ, {
      canSeePatients: false,
    });
    expect(local).toEqual(server);
    expect(JSON.stringify(server)).not.toContain("Rahim");
  });

  it("the controlled register's balance ends at the product's stock", async () => {
    const report = await serverRegister(mongo.db, viewer(), {
      kind: "controlled",
      productId: med,
      ...RANGE,
    });
    if (report.kind !== "controlled") throw new Error(report.kind);
    const product = await mongo.db
      .collection("products")
      .findOne({ _id: med as never });
    expect(report.rows.at(-1)?.balance).toBe(product?.stock);
  });
});

describe("profit: online and offline give the same rows", () => {
  for (const by of ["company", "product"] as const)
    it(by, async () => {
      const params = { by, ...RANGE };
      const server = await serverProfit(mongo.db, viewer(), params);
      const local = await loadProfit(device, params, TZ);
      expect(server.rows.length).toBe(2);
      expect(local).toEqual(server);
    });
});
