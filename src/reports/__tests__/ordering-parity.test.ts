import "fake-indexeddb/auto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCommand } from "@/commands/local/run";
import { localTodaysOrder } from "@/data/ordering";
import { CatalogDB } from "@/features/pharmacy/catalog/db";
import { todayYmd } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { shortListAdvanceId } from "@/lib/short-list";
import { createDevice, type Device } from "../../../tests/helpers/devices";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import {
  type DuePurchase,
  type DueSupplier,
  supplierDues,
} from "../supplier-dues";
import { loadSupplierDues } from "../supplier-dues-local";

vi.mock("server-only", () => ({}));

/**
 * Phase 3 on a device and the server (spec Phase 3 §2, §3, §7, §9): a purchase with an extra cost
 * and a due date, a short-list row with an advance, and a purchase closing rows, all made on one
 * device, synced, and read on a second device. Both devices and the server hold the same balances
 * and rows, the supplier dues agree, and today's order is the same from the device as from the
 * server (src/server/pharmacy-orders.ts).
 */

let mongo: TestMongo;
let storeId: string;
let ownerId: string;

beforeAll(async () => {
  mongo = await startMongo();
  storeId = await mongo.seedStore("Ordering pharmacy");
  ownerId = await mongo.seedUser(storeId, "owner");
}, 120_000);

afterAll(async () => {
  await mongo?.stop();
});

const run = (d: Device, type: string, input: unknown) =>
  runCommand(d.db, d.ctx, type as never, input);

async function medicine(
  d: Device,
  name: string,
  pharmacy: Record<string, unknown>,
  threshold: number,
) {
  const id = newId();
  await run(d, "medicine.create", {
    product: {
      id,
      name,
      unit: "tab",
      purchasePrice: 1_000,
      sellingPrice: 1_500,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 30 },
      ],
      mrp: 45_500,
      mrpPer: 30,
      trackBatch: true,
      lowStockThreshold: threshold,
      sku: name.toUpperCase().replace(/\W/g, ""),
    },
    pharmacy: { catalogId: null, ...pharmacy },
  });
  return id;
}

const boxLine = (productId: string, name: string, batchNo: string) => ({
  productId,
  productName: name,
  unit: "box",
  factor: 30,
  qty: 2_000,
  freeQty: 0,
  unitCost: 38_250,
  discount: 0,
  batchNo,
  expiry: "2028-07-31",
  mrp: 45_500,
  mrpPer: 30,
});

const without = <T extends Record<string, unknown>>(doc: T) => {
  const {
    syncSeq: _s,
    _id: _i,
    storeId: _st,
    ...rest
  } = doc as Record<string, unknown>;
  return rest;
};

describe("ordering: a device and the server agree", () => {
  it("balances, rows, supplier dues and today's order", async () => {
    const a = await createDevice(mongo, storeId, "owner", ownerId);
    const b = await createDevice(mongo, storeId, "owner", ownerId);

    const seclo = await medicine(
      a,
      "Seclo 20",
      {
        generic: "Omeprazole",
        strength: "20 mg",
        form: "Capsule",
        company: "Square",
      },
      120_000,
    );
    const losectil = await medicine(
      a,
      "Losectil 20",
      {
        generic: "Omeprazole",
        strength: "20mg",
        form: "capsule",
        company: "Eskayef",
      },
      60_000,
    );
    const napa = await medicine(
      a,
      "Napa",
      { generic: "Paracetamol", strength: "500 mg", form: "Tablet" },
      30_000,
    );
    const supplierId = newId();
    await run(a, "supplier.create", { id: supplierId, name: "Rahman Pharma" });
    const customerId = newId();
    await run(a, "customer.create", { id: customerId, name: "Rahim" });

    // Two boxes of Seclo with VAT and transport on the invoice, 30 days' credit.
    const purchaseId = newId();
    await run(a, "purchase.create", {
      id: purchaseId,
      supplierId,
      date: "2026-11-20",
      lines: [boxLine(seclo, "Seclo 20", "S1")],
      paid: 10_000,
      extraCost: 2_345,
      dueDate: "2026-12-20",
    });
    // Short list: one with an advance, one free text, one Napa closed by a purchase.
    const withAdvance = newId();
    await run(a, "shortList.add", {
      id: withAdvance,
      productId: losectil,
      name: "Losectil 20",
      qtyText: "1 box",
      qtyBase: 30_000,
      customerId,
      advance: 15_000,
    });
    const freeText = newId();
    await run(a, "shortList.add", {
      id: freeText,
      name: "Sergel 20",
      qtyText: "২ পাতা",
    });
    const napaRow = newId();
    await run(a, "shortList.add", {
      id: napaRow,
      productId: napa,
      name: "Napa",
      qtyBase: 20_000,
    });
    const napaPurchase = newId();
    await run(a, "purchase.create", {
      id: napaPurchase,
      supplierId: null,
      date: "2026-12-01",
      lines: [boxLine(napa, "Napa", "N1")],
      paid: 10_000_000,
    });
    await run(a, "shortList.close", {
      ids: [napaRow],
      purchaseId: napaPurchase,
    });
    await run(a, "shortList.update", {
      id: freeText,
      changes: { note: "ask Square rep" },
    });
    // A catalog medicine the shop does not stock: its company comes from the catalog, on the
    // server's copy and on the device's alike.
    const catalogRow = newId();
    await run(a, "shortList.add", {
      id: catalogRow,
      catalogId: "cat-ace-500",
      name: "Ace 500",
      qtyText: "১ বক্স",
    });

    await a.sync();
    expect(
      (await a.db.outbox.toArray()).filter((op) => op.status !== "synced"),
    ).toEqual([]);
    await b.sync();

    // The money: the supplier is owed the extra cost too; the advance is the customer's credit.
    const supplierDoc = await mongo.db
      .collection("suppliers")
      .findOne({ _id: supplierId as never });
    expect(supplierDoc?.balance).toBe(76_500 + 2_345 - 10_000);
    for (const d of [a, b]) {
      expect((await d.db.suppliers.get(supplierId))?.balance).toBe(
        supplierDoc?.balance,
      );
      expect((await d.db.customers.get(customerId))?.balance).toBe(-15_000);
      expect(
        (await d.db.payments.get(shortListAdvanceId(withAdvance)))?.amount,
      ).toBe(15_000);
    }
    const purchaseDoc = await mongo.db
      .collection("purchases")
      .findOne({ _id: purchaseId as never });
    expect(purchaseDoc).toMatchObject({
      total: 78_845,
      extraCost: 2_345,
      dueDate: "2026-12-20",
    });
    expect(await b.db.purchases.get(purchaseId)).toMatchObject({
      total: 78_845,
      due: 68_845,
      extraCost: 2_345,
      dueDate: "2026-12-20",
    });

    // The short list is the same everywhere.
    const serverRows = await mongo.db
      .collection("shortList")
      .find({ storeId })
      .sort({ _id: 1 })
      .toArray();
    const rowsOf = async (d: Device) =>
      (await d.db.shortList.toArray())
        .sort((x, y) => (x.id < y.id ? -1 : 1))
        .map((r) => without(r as never));
    const pick = (r: Record<string, unknown>) => ({
      status: r.status,
      advance: r.advance ?? 0,
      advanceSaleId: r.advanceSaleId ?? null,
      closedBy: r.closedBy ?? null,
      note: r.note ?? "",
      productId: r.productId ?? null,
      qtyText: r.qtyText ?? "",
    });
    expect((await rowsOf(b)).map(pick)).toEqual(serverRows.map(pick));
    expect((await rowsOf(a)).map(pick)).toEqual(serverRows.map(pick));
    expect(serverRows.find((r) => r._id === (napaRow as never))).toMatchObject({
      status: "done",
      closedBy: napaPurchase,
    });

    // Supplier dues: the server's records through the same rules as the device's.
    const today = "2026-12-18";
    const serverDues = supplierDues(
      (await mongo.db.collection("suppliers").find({ storeId }).toArray()).map(
        (s) => ({ ...s, id: String(s._id) }),
      ) as unknown as DueSupplier[],
      (await mongo.db.collection("purchases").find({ storeId }).toArray()).map(
        (p) => ({ ...p, id: String(p._id) }),
      ) as unknown as DuePurchase[],
      today,
    );
    const serverShape = {
      ...serverDues,
      rows: serverDues.rows.map((r) => ({ ...r, phone: "" })),
    };
    for (const d of [a, b]) {
      const local = await loadSupplierDues(d.db, today);
      expect({
        ...local,
        rows: local.rows.map((r) => ({ ...r, phone: "" })),
      }).toEqual(serverShape);
    }
    expect(serverDues.rows[0]).toMatchObject({
      supplierId,
      nextDueDate: "2026-12-20",
      days: 2,
      state: "upcoming",
    });

    // Today's order: the server's (online mode) and the second device's (offline mode).
    const { serverTodaysOrder } = await import("@/server/pharmacy-orders");
    const { CATALOG_COL } = await import("@/server/catalog/store");
    const aceItem = {
      companyId: "co-beximco",
      formId: "tablet",
      strength: "500 mg",
      genericText: "Paracetamol",
    };
    await mongo.db
      .collection(CATALOG_COL.items)
      .insertOne({ _id: "cat-ace-500", brand: "Ace", ...aceItem } as never);
    await mongo.db
      .collection(CATALOG_COL.companies)
      .insertOne({ _id: "co-beximco", name: "Beximco" } as never);
    const catalogDb = new CatalogDB(`parity-catalog-${newId()}`);
    await catalogDb.items.put({
      id: "cat-ace-500",
      brand: "Ace",
      ...aceItem,
    } as never);
    await catalogDb.companies.put({
      id: "co-beximco",
      name: "Beximco",
    } as never);
    const now = Date.parse("2026-12-18T06:00:00Z");
    const server = await serverTodaysOrder(
      mongo.db,
      { storeId, timeZone: "Asia/Dhaka" } as never,
      now,
    );
    expect(server.today).toBe(todayYmd("Asia/Dhaka", now));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      for (const d of [a, b]) {
        const local = await localTodaysOrder({ db: d.db, catalogDb });
        expect(local.reorder).toEqual(server.reorder);
        expect(local.groups).toEqual(server.groups);
      }
    } finally {
      vi.useRealTimers();
    }
    // Seclo (60 of 120 tablets) and Losectil (none) are both low: the same omeprazole 20 mg
    // capsule, no brand in stock. Napa came in. The short list adds Losectil's box, Sergel, and
    // Ace under its catalog company.
    expect(
      server.groups.map((g) => [
        g.companyName,
        g.lines.map((l) => [l.name, l.boxes, l.qtyText]),
      ]),
    ).toEqual([
      ["Beximco", [["Ace 500", null, "১ বক্স"]]],
      ["Eskayef", [["Losectil 20", 5, ""]]],
      ["Square", [["Seclo 20", 6, ""]]],
      ["", [["Sergel 20", null, "২ পাতা"]]],
    ]);
  }, 120_000);
});
