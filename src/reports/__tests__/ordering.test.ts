import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import type { BatchRow } from "@/lib/batches";
import { newId } from "@/lib/ids";
import { reorderCandidates, reorderFrom, reorderRows } from "../reorder";
import { loadReorderRows } from "../reorder-local";
import {
  type DuePurchase,
  type DueSupplier,
  openPurchaseOf,
  supplierDues,
} from "../supplier-dues";
import { loadSupplierDues } from "../supplier-dues-local";

/**
 * The ordering reports (spec Phase 3 §3, §8): what the shop owes each supplier and by when, and the
 * stock side of the reorder list. Pure rules, and the device reading its records into them.
 */

const TODAY = "2026-12-18";

const supplier = (id: string, balance: number): DueSupplier => ({
  id,
  name: id,
  phone: "",
  balance,
});
const purchase = (
  id: string,
  supplierId: string,
  date: string,
  due: number,
  dueDate: string | null,
  extra: Partial<DuePurchase> = {},
): DuePurchase => ({
  id,
  purchaseNo: id.toUpperCase(),
  supplierId,
  date,
  dueDate,
  due,
  status: "active",
  createdAt: `${date}T10:00:00.000Z`,
  ...extra,
});

describe("supplier dues with due dates", () => {
  const suppliers = [
    supplier("square", 50_000),
    supplier("aci", 30_000),
    supplier("paid-up", 0),
    supplier("beximco", 10_000),
  ];
  const purchases = [
    // Square: 70000 bought, 20000 paid since → the newest 50000 is open.
    purchase("p1", "square", "2026-11-01", 30_000, "2026-12-01"),
    purchase("p2", "square", "2026-11-20", 25_000, "2026-12-10"),
    purchase("p3", "square", "2026-12-15", 15_000, "2026-12-23"),
    purchase("p4", "square", "2026-12-16", 9_000, "2026-12-01", {
      status: "voided",
    }),
    // ACI: due today and later.
    purchase("p5", "aci", "2026-12-01", 10_000, "2026-12-18"),
    purchase("p6", "aci", "2026-12-10", 20_000, "2027-01-30"),
    // Beximco: no credit days given.
    purchase("p7", "beximco", "2026-12-01", 10_000, null),
  ];

  it("takes the balance to cover the newest purchases, and says when each falls due", () => {
    const report = supplierDues(suppliers, purchases, TODAY);
    expect(report.rows.map((r) => r.supplierId)).toEqual([
      "square",
      "aci",
      "beximco",
    ]);
    const [square, aci, beximco] = report.rows;
    expect(
      square.open.map((o) => [o.purchaseId, o.owed, o.days, o.state]),
    ).toEqual([
      ["p1", 10_000, -17, "overdue"],
      ["p2", 25_000, -8, "overdue"],
      ["p3", 15_000, 5, "upcoming"],
    ]);
    expect(square).toMatchObject({
      overdue: 35_000,
      nextDueDate: "2026-12-01",
      days: -17,
      state: "overdue",
    });
    expect(aci).toMatchObject({
      overdue: 0,
      nextDueDate: "2026-12-18",
      days: 0,
      state: "today",
    });
    expect(beximco).toMatchObject({ state: "none", nextDueDate: null });
    expect(report).toMatchObject({
      total: 90_000,
      overdue: 35_000,
      // p3 in 5 days and p5 today.
      dueSoon: 25_000,
    });
  });

  it("a purchase paid off later is no longer due (its `due` is what it left owed when entered)", () => {
    // Square was paid in full after p1..p3: the purchase screen must not say "overdue".
    const paid = supplierDues(
      [supplier("square", 0), ...suppliers.slice(1)],
      purchases,
      TODAY,
    );
    expect(openPurchaseOf(paid, "square", "p2")).toBeNull();
    // Partly paid: the older purchase p1 is covered, p2 still overdue.
    const report = supplierDues(suppliers, purchases, TODAY);
    expect(openPurchaseOf(report, "square", "p2")).toMatchObject({
      owed: 25_000,
      days: -8,
    });
    expect(
      openPurchaseOf(
        supplierDues([supplier("square", 15_000)], purchases, TODAY),
        "square",
        "p1",
      ),
    ).toBeNull();
    expect(openPurchaseOf(undefined, "square", "p2")).toBeNull();
  });

  it("reads the same from the device's records", async () => {
    const db = new StoreDB(`dues-${newId()}`);
    await db.suppliers.bulkAdd(
      suppliers.map((s) => ({
        ...s,
        storeId: "s",
        searchWords: [],
        createdAt: "",
        updatedAt: "",
        version: 1,
        deletedAt: null,
      })) as never,
    );
    await db.purchases.bulkAdd(
      purchases.map((p) => ({ ...p, storeId: "s", total: p.due })) as never,
    );
    expect(await loadSupplierDues(db, TODAY)).toEqual(
      supplierDues(suppliers, purchases, TODAY),
    );
  });
});

describe("reorder rows", () => {
  const product = (
    id: string,
    stock: number,
    threshold: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    name: id,
    stock,
    lowStockThreshold: threshold,
    packs: [
      { unit: "strip", base: 10 },
      { unit: "box", base: 30 },
    ],
    ...extra,
  });
  const batch = (
    id: string,
    productId: string,
    qty: number,
    expiry: string,
    status: BatchRow["status"] = "active",
  ): BatchRow => ({
    id,
    productId,
    batchNo: id,
    expiry,
    qty,
    costTotal: 0,
    costQty: 0,
    receivedAt: "2026-01-01",
    status,
  });

  it("counts only what may be sold today, and keeps the shop's own facts", () => {
    const rows = reorderRows(
      [
        product("b", 100_000, 50_000, { trackBatch: true }),
        product("grocery", 5_000, 10_000, { packs: [] }),
        product("plain", 0, 0),
        product("gone", 0, 10_000, { deletedAt: "2026-12-01" }),
      ],
      [
        batch("b1", "b", 60_000, "2026-11-30"), // expired
        batch("b2", "b", 30_000, "2027-06-30"),
        batch("b3", "b", 10_000, "2027-06-30", "quarantined"),
      ],
      [
        {
          productId: "b",
          catalogId: "i-b",
          generic: " Omeprazole ",
          company: "Local Labs",
        },
      ],
      TODAY,
    );
    expect(rows.map((r) => r.productId)).toEqual(["b", "gone", "grocery"]);
    expect(rows[0]).toMatchObject({
      // 30000 in the good batch, nothing in the pool.
      sellable: 30_000,
      boxBase: 30,
      catalogId: "i-b",
      generic: "Omeprazole",
      company: "Local Labs",
      hidden: false,
    });
    expect(rows[1].hidden).toBe(true);
    expect(rows[2]).toMatchObject({ sellable: 5_000, boxBase: 1 });
    // Low: 30000 ≤ 50000 → 2 × 50000 − 30000 = 70 tablets = 3 boxes of 30.
    const lines = reorderFrom(rows, {
      item: (id) =>
        id === "i-b" ? { companyId: "co-x", strength: "20 mg" } : undefined,
      companyName: (id) => (id === "co-x" ? "Catalog name" : ""),
    });
    expect(lines.map((l) => [l.productId, l.boxes, l.companyName])).toEqual([
      ["b", 3, "Local Labs"],
      ["grocery", 15, ""],
    ]);
    expect(reorderCandidates(rows)[0].strength).toBe("");
  });

  it("reads the same from the device's records", async () => {
    const db = new StoreDB(`reorder-${newId()}`);
    const products = [
      product("b", 100_000, 50_000, { trackBatch: true }),
      product("c", 0, 0),
    ];
    const batches = [batch("b2", "b", 30_000, "2027-06-30")];
    const pharmacy = [
      { id: "c:ph", productId: "c", catalogId: null, generic: "X" },
    ];
    await db.products.bulkAdd(products as never);
    await db.batches.bulkAdd(batches as never);
    await db.pharmacyProducts.bulkAdd(pharmacy as never);
    expect(await loadReorderRows(db, TODAY)).toEqual(
      reorderRows(products, batches, pharmacy, TODAY),
    );
  });
});
