import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import type { ShortListItem } from "@/db/local/types";
import { CatalogDB } from "@/features/pharmacy/catalog/db";
import { newId } from "@/lib/ids";
import { todaysOrderText } from "@/lib/reorder";
import { localList, localTotals } from "../local";
import {
  deviceReorderCatalog,
  localTodaysOrder,
  shortListAdvanceForSale,
  shortListIdsClosedBy,
} from "../ordering";
import { parseListParams, referenceList, referenceTotals } from "../spec";

/**
 * The short list ("ঘাটতি খাতা") as a list (the plain rules, and the device answering the same
 * through its status index), what a purchase closes and a sale's advance (spec Phase 3 §7), and
 * today's order gathered from the device with the device's catalog (§8, §9).
 */

const row = (id: string, f: Partial<ShortListItem> = {}): ShortListItem => ({
  id,
  storeId: "s",
  name: id,
  qtyText: "",
  status: "open",
  createdBy: "u",
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  version: 1,
  ...f,
});

const docs = [
  row("a", { productId: "p1", customerId: "c1", advance: 5_000 }),
  row("b", {
    status: "ordered",
    productId: "p2",
    createdAt: "2026-12-02T10:00:00.000Z",
  }),
  row("c", {
    status: "done",
    productId: "p1",
    customerId: "c1",
    advance: 3_000,
    createdAt: "2026-12-03T10:00:00.000Z",
  }),
  row("d", {
    customerId: "c1",
    advance: 2_000,
    advanceSaleId: "sale-1",
    productId: "p1",
    createdAt: "2026-12-04T10:00:00.000Z",
  }),
  row("e", { deletedAt: "2026-12-05T00:00:00.000Z" }),
];
type Doc = Record<string, unknown>;

async function deviceWith(rows: ShortListItem[]) {
  const db = new StoreDB(`short-list-${newId()}`);
  await db.shortList.bulkAdd(rows);
  return db;
}

describe("the shortList list", () => {
  it("filters by status, customer, product and unused advance, newest first, like the rules", async () => {
    const db = await deviceWith(docs);
    const cases: Array<[Doc, string[]]> = [
      [{}, ["d", "b", "a"]],
      [{ status: "all" }, ["d", "c", "b", "a"]],
      [{ status: "open" }, ["d", "a"]],
      [{ status: "ordered" }, ["b"]],
      [{ status: "done" }, ["c"]],
      [{ customerId: "c1", status: "all" }, ["d", "c", "a"]],
      [{ productId: "p1" }, ["d", "a"]],
      [{ advanceOnly: true, status: "all" }, ["c", "a"]],
      [{ sort: "oldest" }, ["a", "b", "d"]],
    ];
    for (const [input, expected] of cases) {
      const params = parseListParams("shortList", input);
      const reference = referenceList(
        "shortList",
        docs as unknown as Doc[],
        params,
        "UTC",
      ).map((d) => d.id);
      const local = (
        await localList(db, "shortList", params, 100, "UTC")
      ).items.map((d) => d.id);
      expect(local, JSON.stringify(input)).toEqual(reference);
      expect(local, JSON.stringify(input)).toEqual(expected);
    }
  });

  it("totals the advances still to be used", async () => {
    const db = await deviceWith(docs);
    const params = parseListParams("shortList", { status: "all" });
    const totals = await localTotals(db, "shortList", params, "UTC");
    expect(totals).toEqual({ count: 4, advance: 8_000 });
    expect(totals).toEqual(
      referenceTotals(
        "shortList",
        referenceList("shortList", docs as unknown as Doc[], params),
      ),
    );
  });

  it("finds the rows a purchase closes: still wanted, for a product it brought in", async () => {
    const db = await deviceWith(docs);
    expect(
      (await shortListIdsClosedBy("offline", ["p1", "p9"], db)).sort(),
    ).toEqual(["a", "d"]);
    expect(await shortListIdsClosedBy("offline", ["p2"], db)).toEqual(["b"]);
    expect(await shortListIdsClosedBy("offline", [], db)).toEqual([]);
  });

  it("offers a customer's unused advances on a sale of the item, capped by credit and bill", async () => {
    const db = await deviceWith(docs);
    const asked = (
      extra: Partial<{ total: number; availableCredit: number }>,
    ) =>
      shortListAdvanceForSale(
        "offline",
        {
          customerId: "c1",
          productIds: ["p1"],
          total: 100_000,
          availableCredit: 100_000,
          ...extra,
        },
        db,
      );
    // a (open) and c (closed by its purchase, advance still unused); d's advance is used.
    const all = await asked({});
    expect(all.creditUsed).toBe(8_000);
    expect(all.rows.map((r) => r.id).sort()).toEqual(["a", "c"]);
    expect((await asked({ total: 6_000 })).creditUsed).toBe(6_000);
    expect((await asked({ availableCredit: 1_000 })).creditUsed).toBe(1_000);
    expect(
      (
        await shortListAdvanceForSale(
          "offline",
          {
            customerId: null,
            productIds: ["p1"],
            total: 1,
            availableCredit: 1,
          },
          db,
        )
      ).creditUsed,
    ).toBe(0);
  });
});

describe("a row asked for by catalog item only (the shop did not stock it yet)", () => {
  // Rahim left ৳200 on catalog medicine C; the shop then added C as its product p7.
  const rows = [
    row("k", { catalogId: "C", customerId: "c1", advance: 20_000 }),
    row("free", { name: "something" }),
  ];
  async function stocked() {
    const db = await deviceWith(rows);
    await db.pharmacyProducts.add({
      id: "p7:ph",
      storeId: "s",
      productId: "p7",
      catalogId: "C",
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:00.000Z",
      version: 1,
    } as never);
    return db;
  }

  it("its advance is offered and used when that product is sold to the customer", async () => {
    const db = await stocked();
    const found = await shortListAdvanceForSale(
      "offline",
      {
        customerId: "c1",
        productIds: ["p7"],
        total: 100_000,
        availableCredit: 100_000,
      },
      db,
    );
    expect(found.creditUsed).toBe(20_000);
    expect(found.rows.map((r) => r.id)).toEqual(["k"]);
    // Another product of the shop does not match it.
    expect(
      (
        await shortListAdvanceForSale(
          "offline",
          {
            customerId: "c1",
            productIds: ["p8"],
            total: 100_000,
            availableCredit: 100_000,
          },
          db,
        )
      ).creditUsed,
    ).toBe(0);
  });

  it("a purchase of that product closes it (free-text rows stay for the hand)", async () => {
    const db = await stocked();
    expect(await shortListIdsClosedBy("offline", ["p7"], db)).toEqual(["k"]);
    expect(await shortListIdsClosedBy("offline", ["p8"], db)).toEqual([]);
  });
});

describe("today's order on the device", () => {
  async function catalog() {
    const db = new CatalogDB(`order-catalog-${newId()}`);
    const item = (id: string, companyId: string, strength: string) => ({
      id,
      v: 1,
      brand: id,
      companyId,
      formId: "tab",
      strength,
      genericIds: ["g-omeprazole"],
      genericText: "Omeprazole",
      dar: [],
      rx: "otc",
      system: "allopathic",
      coldChain: false,
      status: "active",
      packs: [],
      tok: [],
    });
    await db.items.bulkPut([
      item("i-seclo", "co-square", "20 mg"),
      item("i-losectil", "co-eskayef", "20 mg"),
      item("i-omep40", "co-square", "40 mg"),
    ] as never);
    await db.companies.bulkPut([
      { id: "co-square", name: "Square", short: "SQ", status: "active" },
      { id: "co-eskayef", name: "Eskayef", short: "SK", status: "active" },
      { id: "co-aci", name: "ACI", short: "ACI", status: "active" },
    ]);
    return db;
  }

  async function shop() {
    const db = new StoreDB(`order-${newId()}`);
    const product = (
      id: string,
      name: string,
      stock: number,
      threshold: number,
    ) => ({
      id,
      storeId: "s",
      name,
      nameBn: "",
      sku: id,
      unit: "tab",
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 100 },
      ],
      stock,
      lowStockThreshold: threshold,
      sellingPrice: 100,
      purchasePrice: 50,
      isActive: true,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      version: 1,
      deletedAt: null,
    });
    await db.products.bulkPut([
      // Seclo and Losectil: the same generic, strength and form; both low → both listed.
      product("seclo", "Seclo 20", 50_000, 100_000),
      product("losectil", "Losectil 20", 0, 100_000),
      // Omep 40: low, but another 40 mg brand (custom, in stock) covers it.
      product("omep40", "Omep 40", 10_000, 100_000),
      product("custom40", "Omeprazole 40 (local)", 500_000, 0),
      // A product with no threshold and no stock: never reordered by itself.
      product("napa", "Napa", 0, 0),
    ] as never);
    const ph = (productId: string, f: Record<string, unknown>) => ({
      id: `${productId}:ph`,
      productId,
      storeId: "s",
      overrides: [],
      version: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      ...f,
    });
    await db.pharmacyProducts.bulkPut([
      ph("seclo", { catalogId: "i-seclo" }),
      ph("losectil", { catalogId: "i-losectil" }),
      ph("omep40", { catalogId: "i-omep40" }),
      ph("custom40", {
        catalogId: null,
        generic: "Omeprazole",
        strength: "40mg",
        formId: "tab",
        company: "Local Labs",
      }),
    ] as never);
    await db.shortList.bulkPut([
      row("r1", { productId: "seclo", qtyBase: 250_000 }),
      row("r2", { name: "Sergel 20", catalogId: null, qtyText: "২ পাতা" }),
      row("r3", { name: "Xyz", companyId: "co-aci", qtyText: "1 box" }),
      row("r4", { productId: "losectil", status: "ordered" }),
    ]);
    await db.suppliers.bulkPut([
      {
        id: "sup-1",
        storeId: "s",
        name: "Rahman Pharma",
        phone: "",
        balance: 0,
        companyIds: ["co-square"],
        searchWords: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        version: 1,
        deletedAt: null,
      },
    ] as never);
    return db;
  }

  it("groups the reorder list and the open short list by company, in boxes", async () => {
    const [db, catalogDb] = [await shop(), await catalog()];
    const order = await localTodaysOrder({ db, catalogDb });
    expect(
      order.reorder.map((l) => [l.productId, l.boxes, l.companyName]),
    ).toEqual([
      // 2 × 100 tabs − 0 = 200 tabs = 2 boxes; 2 × 100 − 50 = 150 tabs → 2 boxes.
      ["losectil", 2, "Eskayef"],
      ["seclo", 2, "Square"],
    ]);
    expect(
      order.groups.map((g) => ({
        company: g.companyName,
        suppliers: g.suppliers.map((s) => s.name),
        lines: g.lines.map((l) => [l.name, l.boxes, l.qtyText]),
      })),
    ).toEqual([
      { company: "ACI", suppliers: [], lines: [["Xyz", null, "1 box"]] },
      {
        company: "Eskayef",
        suppliers: [],
        lines: [["Losectil 20", 2, ""]],
      },
      {
        company: "Square",
        suppliers: ["Rahman Pharma"],
        // The reorder's 2 boxes plus the short list's 250 tablets (3 boxes).
        lines: [["Seclo 20", 5, ""]],
      },
      { company: "", suppliers: [], lines: [["Sergel 20", null, "২ পাতা"]] },
    ]);
    const text = todaysOrderText(order.groups, { date: "2026-12-18" });
    expect(text).toContain("*আজকের অর্ডার* — ১৮/১২/২০২৬");
    expect(text).toContain("১. Seclo 20 — ৫ বক্স");
    expect(text).toContain("*অন্যান্য*");
    expect(text).toContain("মোট ৪টি আইটেম");
  });

  it("works without a catalog on the device (the shop's own facts only)", async () => {
    const db = await shop();
    const order = await localTodaysOrder({
      db,
      catalogDb: new CatalogDB(`empty-${newId()}`),
    });
    // Without generics every product is its own group: the three low ones are listed.
    expect(order.reorder.map((l) => l.productId).sort()).toEqual([
      "losectil",
      "omep40",
      "seclo",
    ]);
    const none = await deviceReorderCatalog(
      [],
      [],
      new CatalogDB(`e-${newId()}`),
    );
    expect(none.companyName("co-square")).toBe("");
  });
});
