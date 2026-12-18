import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import { newId } from "@/lib/ids";
import { MED_FORMS } from "@/lib/med-forms";
import { CatalogDB } from "../db";
import {
  acceptCatalogUpdate,
  catalogUpdatesFor,
  localCatalogUpdates,
  withCatalogNames,
} from "../updates";
import { item } from "./fixtures";

/**
 * Catalog update badges on the device (plan §4.7): a new brand name or box count shows "আপডেট আছে"
 * until accepted; a new strip size only says to add a separate product; nothing for a version
 * already seen, a custom medicine, or a deleted product.
 */

async function catalog(rows: Array<Record<string, unknown>>) {
  const db = new CatalogDB(`upd-catalog-${newId()}`);
  await db.items.bulkPut(rows.map(({ t: _t, ...r }) => r) as never);
  await db.forms.bulkPut(
    MED_FORMS.map((f) => ({
      id: f.id,
      name: f.name,
      nameBn: f.nameBn,
      abbr: f.abbr,
      base: f.base,
      splittable: f.splittable,
    })) as never,
  );
  return db;
}

const packs = [
  { unit: "strip" as const, base: 10 },
  { unit: "box" as const, base: 100 },
];

describe("catalog update badges", () => {
  it("brand and box changes show until accepted; a strip-size change says to add a product", async () => {
    const cat = await catalog([
      item("i-a", "Napa One", "500 mg", "tab", "co-bex", [], {
        v: 9,
        packs: [{ label: "10x10", base: "tab", inner: 10, outer: 12 }],
      }),
      item("i-b", "Seclo", "20 mg", "cap", "co-sq", [], {
        v: 9,
        packs: [{ label: "14x5", base: "cap", inner: 14 }],
      }),
      item("i-c", "Ace", "500 mg", "tab", "co-sq", [], { v: 3 }),
    ]);
    const updates = await catalogUpdatesFor(cat, [
      {
        product: { id: "p1", name: "Napa 500 mg Tab", packs },
        ph: { catalogId: "i-a", catalogSeenV: 4 },
      },
      {
        product: { id: "p2", name: "Seclo 20 mg Cap", packs },
        ph: { catalogId: "i-b", catalogSeenV: 4 },
      },
      // Seen already.
      {
        product: { id: "p3", name: "Something else", packs },
        ph: { catalogId: "i-c", catalogSeenV: 3 },
      },
      // A custom medicine: never.
      {
        product: { id: "p4", name: "Herbal", packs },
        ph: { catalogId: null },
      },
    ]);
    expect([...updates.keys()]).toEqual(["p1", "p2"]);
    const napa = updates.get("p1");
    expect(napa).toMatchObject({
      v: 9,
      brand: { to: "Napa One" },
      box: { from: 10, to: 12 },
    });
    expect(napa?.catalogName).toMatch(/^Napa One 500 mg \S+$/);
    expect(updates.get("p2")).toMatchObject({
      stripSize: { from: 10, to: 14 },
    });
    expect(updates.get("p2")?.brand).toBeUndefined();

    // Accepting: the catalog's name, the box for future purchases, and the version seen.
    const accepted = acceptCatalogUpdate(
      { name: "Napa 500 mg Tab", packs },
      napa as never,
    );
    expect(accepted).toEqual({
      changes: {
        name: napa?.catalogName,
        packs: [
          { unit: "strip", base: 10 },
          { unit: "box", base: 120 },
        ],
      },
      pharmacy: { catalogSeenV: 9 },
    });
    // A strip size is never applied: accepting only hides the badge.
    expect(
      acceptCatalogUpdate(
        { name: "Seclo 20 mg Cap", packs },
        updates.get("p2") as never,
      ),
    ).toEqual({ changes: {}, pharmacy: { catalogSeenV: 9 } });
  });

  it("reads the shop's medicines from the device, skipping deleted products", async () => {
    const cat = await catalog([
      item("i-a", "Napa One", "500 mg", "tab", "co-bex", [], { v: 9 }),
    ]);
    const shop = new StoreDB(`upd-shop-${newId()}`);
    const base = {
      storeId: "s",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      createdBy: "u",
      deviceId: "d",
      version: 1,
      overrides: [],
    };
    await shop.pharmacyProducts.bulkAdd([
      { ...base, id: "p1:ph", productId: "p1", catalogId: "i-a" },
      { ...base, id: "p2:ph", productId: "p2", catalogId: "i-a" },
    ] as never);
    await shop.products.bulkAdd([
      { id: "p1", name: "Napa 500 mg Tab", stock: 0 },
      {
        id: "p2",
        name: "Napa 500 mg Tab",
        stock: 0,
        deletedAt: "2026-12-02T00:00:00.000Z",
      },
    ] as never);
    const updates = await localCatalogUpdates(shop, cat);
    expect([...updates.keys()]).toEqual(["p1"]);
  });

  it("names the server's badges from the device's catalog (the brand when it has none)", async () => {
    const cat = await catalog([
      item("i-a", "Napa One", "500 mg", "tab", "co-bex", [], { v: 9 }),
    ]);
    const named = await withCatalogNames(cat, [
      {
        productId: "p1",
        catalogId: "i-a",
        update: { v: 9, brand: { to: "Napa One" } },
      },
      {
        productId: "p2",
        catalogId: "i-x",
        update: { v: 9, brand: { to: "Xyz" } },
      },
    ]);
    expect(named.get("p1")?.catalogName).toMatch(/^Napa One 500 mg/);
    expect(named.get("p2")).toMatchObject({
      catalogName: "Xyz",
      catalogId: "i-x",
      v: 9,
    });
  });
});
