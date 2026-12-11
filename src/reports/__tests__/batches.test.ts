import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCommand } from "@/commands/local/run";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import { newId } from "@/lib/ids";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import {
  batchReports,
  expiryByMonth,
  hideBatchCost,
  nextMonths,
  type ReportBatch,
  type ReportProduct,
  saleExceptions,
  stockProblems,
  stockValue,
} from "../batches";
import { loadBatchReports } from "../batches-local";

/**
 * The pharmacy's stock reports (expiry by month, stock value, stock problems, exceptions): the rules
 * themselves, and the same answer from the phone that did the work, a second phone, and the server.
 */

const TODAY = "2026-12-11";

const product = (
  id: string,
  f: Partial<ReportProduct> = {},
): ReportProduct => ({
  id,
  stock: 0,
  purchasePrice: 1_000,
  mrp: 45_500,
  mrpPer: 30,
  trackBatch: true,
  ...f,
});
const batch = (
  id: string,
  productId: string,
  f: Partial<ReportBatch> = {},
): ReportBatch => ({
  id,
  productId,
  batchNo: id,
  expiry: "2027-07-31",
  qty: 30_000,
  costTotal: 33_000,
  costQty: 30_000,
  receivedAt: "2026-12-01",
  status: "active",
  mrp: 45_500,
  mrpPer: 30,
  ...f,
});

describe("the rules", () => {
  it("lists the next 12 months from this one", () => {
    expect(nextMonths("2026-12-11")).toEqual([
      "2026-12",
      "2027-01",
      "2027-02",
      "2027-03",
      "2027-04",
      "2027-05",
      "2027-06",
      "2027-07",
      "2027-08",
      "2027-09",
      "2027-10",
      "2027-11",
    ]);
  });

  it("puts stock by when it expires: expired, each month, later, none printed, unknown (the pool)", () => {
    const products = [
      product("p1", { stock: 30_000 + 30_000 + 10_000 + 30_000 + 5_000 }),
      product("grocery", { trackBatch: false, stock: 99_000 }),
    ];
    const batches = [
      batch("exp", "p1", { expiry: "2026-12-10" }),
      batch("jul", "p1", { expiry: "2027-07-31" }),
      batch("dec", "p1", {
        expiry: "2026-12-11",
        qty: 10_000,
        costTotal: 10_000,
        costQty: 10_000,
      }),
      batch("far", "p1", { expiry: "2029-01-31" }),
      batch("gone", "p1", { qty: 0 }),
      batch("merged", "p1", { status: "merged", qty: 0 }),
    ];
    const buckets = new Map(
      expiryByMonth(products, batches, TODAY).map((b) => [b.key, b]),
    );
    expect(buckets.get("expired")).toMatchObject({
      count: 1,
      worth: { qty: 30_000, cost: 33_000, mrp: 45_500 },
    });
    // Expiring today is still this month (and still sellable).
    expect(buckets.get("2026-12")?.count).toBe(1);
    expect(buckets.get("2027-07")?.worth.qty).toBe(30_000);
    expect(buckets.get("later")?.count).toBe(1);
    expect(buckets.get("none")?.count).toBe(0);
    // 5 tablets in no batch: unknown expiry, at the purchase price and the product's MRP.
    expect(buckets.get("unknown")).toMatchObject({
      count: 1,
      worth: { qty: 5_000, cost: 5_000, mrp: Math.round((45_500 * 5) / 30) },
    });
    expect([...buckets.keys()]).toHaveLength(16);
  });

  it("values stock by whether it can be sold, a batch below zero as zero (counted apart)", () => {
    const products = [
      product("p1", { stock: 30_000 + 30_000 + 30_000 - 10_000 }),
    ];
    const value = stockValue(
      products,
      [
        batch("ok", "p1"),
        batch("exp", "p1", { expiry: "2026-11-30" }),
        batch("q", "p1", { status: "quarantined" }),
        batch("neg", "p1", { qty: -10_000 }),
      ],
      TODAY,
    );
    expect(value.sellable).toEqual({ qty: 30_000, cost: 33_000, mrp: 45_500 });
    expect(value.expired.qty).toBe(30_000);
    expect(value.setAside.qty).toBe(30_000);
    expect(value.negativeBatches).toBe(1);
    // Batches sum to 80 tablets, the product holds 80: nothing in the pool.
    expect(value.pool.qty).toBe(0);
  });

  it("lists what needs fixing, leaving uncounted products out (they are only counted)", () => {
    const products = [
      product("p1", { stock: -5_000 + -2_000 }),
      product("p2", { stockStatus: "uncounted", stock: -9_000 }),
      product("p3", { stock: 0 }),
    ];
    const result = stockProblems(
      products,
      [
        batch("neg", "p1", { qty: -5_000 }),
        batch("stub", "p3", { qty: 0, stub: true }),
      ],
      [
        {
          purchaseId: "pu1",
          productId: "p3",
          batchId: "stub",
          flags: ["mrpMismatch"],
        },
        { purchaseId: "pu2", productId: "p3", flags: [] },
      ],
    );
    expect(result.uncounted).toBe(1);
    expect(result.problems).toEqual([
      { kind: "negativeBatch", productId: "p1", batchId: "neg", qty: -5_000 },
      { kind: "negativePool", productId: "p1", qty: -2_000 },
      { kind: "stub", productId: "p3", batchId: "stub" },
      {
        kind: "mrpMismatch",
        productId: "p3",
        purchaseId: "pu1",
        batchId: "stub",
      },
    ]);
  });

  it("lists flagged sales newest first, and hides every cost for a cashier", () => {
    expect(
      saleExceptions([
        {
          id: "s1",
          invoiceNo: "A-1",
          createdAt: "2026-12-01T00:00:00Z",
          flags: ["staleMrp"],
        },
        { id: "s2", invoiceNo: "A-2", createdAt: "2026-12-02T00:00:00Z" },
        {
          id: "s3",
          invoiceNo: "A-3",
          createdAt: "2026-12-03T00:00:00Z",
          flags: ["expiredBatch"],
        },
      ]).map((e) => e.saleId),
    ).toEqual(["s3", "s1"]);
    const hidden = hideBatchCost(
      batchReports(
        [product("p1", { stock: 30_000 })],
        [batch("b", "p1")],
        [],
        TODAY,
      ),
    );
    expect(hidden.value.sellable.cost).toBe(0);
    expect(hidden.value.sellable.mrp).toBe(45_500);
    expect(hidden.expiry.every((b) => b.worth.cost === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------

let mongo: TestMongo;
let storeId: string;
let ownerId: string;

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Batch Reports Pharmacy");
  ownerId = await mongo.seedUser(storeId, "owner");
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

async function medicine(d: Device) {
  const id = newId();
  await runCommand(d.db, d.ctx, "product.create", {
    id,
    name: "Product B",
    unit: "tab",
    packs: [
      { unit: "strip", base: 10 },
      { unit: "box", base: 30 },
    ],
    mrp: 45_500,
    mrpPer: 30,
    purchasePrice: 1_000,
    sellingPrice: 1,
    trackBatch: true,
    openingStock: 6_000,
    openingMovementId: newId(),
  });
  return id;
}

/** What the server's records give, by the same rules. */
async function serverReports(today: string) {
  const read = async (name: string): Promise<Array<Record<string, unknown>>> =>
    (await mongo.db.collection(name).find({ storeId }).toArray()).map(
      ({ _id, ...doc }) => ({ ...doc, id: String(_id) }),
    );
  const items = (await read("purchases")).flatMap((p) =>
    ((p.items as Array<Record<string, unknown>>) ?? []).map((i) => ({
      ...i,
      purchaseId: p.id,
    })),
  );
  return batchReports(
    (await read("products")) as never,
    (await read("batches")) as never,
    items as never,
    today,
  );
}

describe("the same reports from a phone, another phone and the server", () => {
  it("agree after a purchase, opening stock, sales and a write-off", async () => {
    // The shop's day is fixed (batches expire; Date only, Mongo's timers keep running).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T06:00:00Z"));
    try {
      await agreeAfterPurchaseAndSales();
    } finally {
      vi.useRealTimers();
    }
  });
});

async function agreeAfterPurchaseAndSales() {
  {
    const a = await createDevice(mongo, storeId, "owner", ownerId);
    const b = await createDevice(mongo, storeId, "owner", ownerId);
    const p = await medicine(a);
    await runCommand(a.db, a.ctx, "purchase.create", {
      id: newId(),
      date: "2026-12-01",
      lines: [
        {
          productId: p,
          productName: "Product B",
          unit: "box",
          factor: 30,
          qty: 10_000,
          freeQty: 1_000,
          unitCost: 38_250,
          discount: 7_650,
          batchNo: "BX-2307A",
          expiry: "2027-07-31",
          mrp: 45_500,
          mrpPer: 30,
        },
      ],
      paid: 10_000_000,
    });
    await runCommand(a.db, a.ctx, "stock.opening", {
      id: newId(),
      lines: [
        {
          productId: p,
          productName: "Product B",
          factor: 1,
          qty: 20_000,
          batchNo: "X",
          expiry: "2027-03-31",
          unitCost: 1_100,
        },
      ],
    });
    const price = Math.floor((45_500 * 10) / 30);
    await runCommand(a.db, a.ctx, "sale.create", {
      id: newId(),
      lines: [
        {
          productId: p,
          productName: "Product B",
          unit: "strip",
          qty: 2_000,
          factor: 10,
          listPrice: price,
          unitPrice: price,
          unitCost: 0,
          discount: 0,
        },
      ],
      tendered: 10_000_000,
    });
    const id = newId();
    await runCommand(a.db, a.ctx, "stock.adjust", {
      id,
      movementId: `${id}:m0`,
      productId: p,
      type: "damage",
      qtyDelta: -3_000,
      batchId: batchIdFor(
        storeId,
        p,
        batchIdentity({ batchNo: "BX-2307A", expiry: "2027-07-31" }),
      ),
      reason: "damaged",
    });

    const today = "2026-12-11";
    const before = await loadBatchReports(a.db, today);
    await a.sync();
    await b.sync();
    const onA = await loadBatchReports(a.db, today);
    const onB = await loadBatchReports(b.db, today);
    const onServer = await serverReports(today);

    expect(onA).toEqual(before);
    expect(onB).toEqual(onA);
    expect(onServer).toEqual(onA);
    // (Pool 6, X 20, BX 330: both strips came from X, then 3 tablets were written off BX.)
    expect(onA.value.sellable.qty + onA.value.pool.qty).toBe(
      6_000 + 20_000 + 330_000 - 20_000 - 3_000,
    );
  }
}
