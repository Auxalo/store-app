import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import type { Batch } from "@/db/local/types";
import { newId } from "@/lib/ids";
import { localList, localRecord } from "../local";
import { parseListParams, referenceList } from "../spec";

/**
 * The `batches` list (a product's batches; every batch expiring in a range): the plain rules, and
 * the device answering the same through its `productId` index.
 */

const batch = (id: string, f: Partial<Batch>): Batch => ({
  id,
  storeId: "s",
  productId: "p1",
  batchNo: id,
  batchKey: id.toUpperCase(),
  expiry: "2027-07-31",
  qty: 10_000,
  costTotal: 10_000,
  costQty: 10_000,
  receivedAt: "2026-12-01",
  status: "active",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  createdBy: "u",
  deviceId: "d",
  version: 1,
  ...f,
});

const docs = [
  batch("b1", { expiry: "2027-07-31" }),
  batch("b2", { expiry: "2027-03-31" }),
  batch("b3", { expiry: "2027-03-31", productId: "p2" }),
  batch("b4", { expiry: "2026-11-30", qty: 0 }),
  batch("b5", { expiry: "2027-01-31", status: "merged", qty: 0 }),
  batch("b6", { expiry: "2027-05-31", status: "quarantined" }),
];
type Doc = Record<string, unknown>;
const ids = (list: Doc[]) => list.map((d) => d.id);
const list = (input: Doc) =>
  ids(
    referenceList(
      "batches",
      docs as unknown as Doc[],
      parseListParams("batches", input),
    ),
  );

describe("batches list", () => {
  it("lists every batch that stands on its own, first expiry first", () => {
    expect(list({})).toEqual(["b4", "b2", "b3", "b6", "b1"]);
    expect(list({ status: "all" })).toContain("b5");
    expect(list({ status: "quarantined" })).toEqual(["b6"]);
  });

  it("filters by product, by expiry range and by holding stock", () => {
    expect(list({ productId: "p1" })).toEqual(["b4", "b2", "b6", "b1"]);
    expect(list({ expiryFrom: "2027-01-01", expiryTo: "2027-05-31" })).toEqual([
      "b2",
      "b3",
      "b6",
    ]);
    expect(list({ stock: "in", expiryTo: "2026-12-31" })).toEqual([]);
    expect(list({ sort: "expiry", dir: "desc" })[0]).toBe("b1");
  });

  it("the device gives the same answer, and a product's record comes with its batches", async () => {
    const db = new StoreDB(`batches-list-${newId()}`);
    await db.batches.bulkAdd(docs);
    for (const input of [
      {},
      { productId: "p1" },
      { productId: "p2" },
      { expiryFrom: "2027-01-01", status: "all" },
    ]) {
      const params = parseListParams("batches", input);
      const page = await localList(db, "batches", params, 50, "Asia/Dhaka");
      expect(ids(page.items)).toEqual(list(input));
    }
    await db.products.add({
      id: "p1",
      storeId: "s",
      name: "B",
      nameBn: "",
      sku: "A1",
      barcode: "",
      categoryId: null,
      unit: "tab",
      purchasePrice: 1,
      sellingPrice: 1,
      stock: 0,
      lowStockThreshold: 0,
      isActive: true,
      trackBatch: true,
      searchWords: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      createdBy: "u",
      deviceId: "d",
      version: 1,
    } as never);
    const record = await localRecord(db, "products", "p1");
    // Every batch (merged ones too, so old sales still find theirs), first expiry first.
    expect(ids(record?.extra.batches ?? [])).toEqual([
      "b4",
      "b5",
      "b2",
      "b6",
      "b1",
    ]);
  });
});
