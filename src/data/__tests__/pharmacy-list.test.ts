import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import type { PharmacyProduct, Product } from "@/db/local/types";
import { newId } from "@/lib/ids";
import { localList, localRecord } from "../local";
import { localShopCatalogIds } from "../pharmacy";
import { parseListParams, referenceList } from "../spec";

/**
 * The `pharmacyProducts` list (a medicine's record; the medicines list's filters: company, generic,
 * rack, "not in the catalog", "to review"): the plain rules, and the device answering the same
 * through its indexes. A medicine's own screen gets its record with the product.
 */

const ph = (
  productId: string,
  f: Partial<PharmacyProduct>,
): PharmacyProduct => ({
  id: `${productId}:ph`,
  productId,
  storeId: "s",
  catalogId: null,
  overrides: [],
  createdAt: `2026-12-0${productId.slice(1)}T00:00:00.000Z`,
  updatedAt: "2026-12-01T00:00:00.000Z",
  createdBy: "u",
  deviceId: "d",
  version: 1,
  ...f,
});

const docs = [
  ph("p1", {
    catalogId: "i-napa",
    companyId: "co-bex",
    genericIds: ["g-para"],
    shelf: "A1",
  }),
  ph("p2", {
    catalogId: "i-seclo20",
    companyId: "co-sq",
    genericIds: ["g-omep"],
    review: true,
  }),
  ph("p3", { catalogId: null, generic: "Herbal", shelf: "a1" }),
  ph("p4", {
    catalogId: "i-napa",
    companyId: "co-bex",
    deletedAt: "2026-12-05T00:00:00.000Z",
  }),
];
type Doc = Record<string, unknown>;
const ids = (list: Doc[]) => list.map((d) => d.id);
const list = (input: Doc) =>
  ids(
    referenceList(
      "pharmacyProducts",
      docs as unknown as Doc[],
      parseListParams("pharmacyProducts", input),
    ),
  );

describe("the pharmacyProducts list", () => {
  it("filters by product, catalog item, company, generic, rack, custom and review", () => {
    expect(list({})).toEqual(["p3:ph", "p2:ph", "p1:ph"]);
    expect(list({ sort: "oldest" })).toEqual(["p1:ph", "p2:ph", "p3:ph"]);
    expect(list({ productId: "p2" })).toEqual(["p2:ph"]);
    expect(list({ catalogId: "i-napa" })).toEqual(["p1:ph"]);
    expect(list({ catalogId: "none" })).toEqual(["p3:ph"]);
    expect(list({ companyId: "co-sq" })).toEqual(["p2:ph"]);
    expect(list({ genericId: "g-para" })).toEqual(["p1:ph"]);
    expect(list({ shelf: "A1" })).toEqual(["p3:ph", "p1:ph"]);
    expect(list({ review: true })).toEqual(["p2:ph"]);
  });

  it("the device gives the same answers, and a medicine's record comes with its product", async () => {
    const db = new StoreDB(`ph-list-${newId()}`);
    await db.pharmacyProducts.bulkAdd(docs);
    for (const input of [
      {},
      { productId: "p1" },
      { catalogId: "i-napa" },
      { catalogId: "none" },
      { review: true },
      { genericId: "g-omep" },
    ]) {
      const params = parseListParams("pharmacyProducts", input);
      const page = await localList(
        db,
        "pharmacyProducts",
        params,
        50,
        "Asia/Dhaka",
      );
      expect(ids(page.items)).toEqual(list(input));
    }
    await db.products.add({
      id: "p1",
      name: "Napa",
      trackBatch: true,
      stock: 0,
      searchWords: [],
    } as unknown as Product);
    const record = await localRecord(db, "products", "p1");
    expect(record?.extra.pharmacyProducts).toMatchObject([{ id: "p1:ph" }]);
  });

  it("'already in the shop' counts only medicines whose product is still there", async () => {
    const db = new StoreDB(`ph-ids-${newId()}`);
    await db.pharmacyProducts.bulkAdd([
      ...docs,
      ph("p5", { catalogId: "i-fexo" }),
    ]);
    const product = (id: string, deletedAt: string | null = null) =>
      ({
        id,
        name: id,
        trackBatch: true,
        stock: 0,
        searchWords: [],
        deletedAt,
      }) as unknown as Product;
    await db.products.bulkAdd([
      product("p1"),
      product("p2"),
      product("p3"),
      product("p4"),
      // Deleted by a manager: its record is still on the device, but it is no longer stocked.
      product("p5", "2026-12-06T00:00:00.000Z"),
    ]);
    // p3 is custom (no catalog item), p4's record is deleted, p5's product is deleted.
    expect((await localShopCatalogIds(db)).sort()).toEqual([
      "i-napa",
      "i-seclo20",
    ]);
  });
});
