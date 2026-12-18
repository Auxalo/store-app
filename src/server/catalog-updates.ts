import type { Db } from "mongodb";
import {
  type CatalogPackFacts,
  type CatalogUpdate,
  catalogUpdateOf,
} from "@/lib/catalog-updates";
import { CATALOG_COL } from "./catalog/store";

/** A stocked medicine whose catalog row changed in a way the owner decides on ("আপডেট আছে"). */
export interface CatalogUpdateRow {
  productId: string;
  catalogId: string;
  update: CatalogUpdate;
}

/**
 * The catalog update badges of a shop (online mode; plan §4.7 table, Phase 2): every medicine linked
 * to a catalog row whose version is newer than the one the shop last saw (`catalogSeenV`) and whose
 * brand name, box count or strip size differs (src/lib/catalog-updates.ts, the same rule the device
 * applies to its own copy). Generic, company and form text and the rx class are read live, so they
 * never need a badge. Three reads, only for a shop with pharmacy records.
 */
export async function serverCatalogUpdates(
  db: Db,
  storeId: string,
): Promise<CatalogUpdateRow[]> {
  const links = await db
    .collection("pharmacyProducts")
    .find(
      { storeId, catalogId: { $type: "string" }, deletedAt: null },
      { projection: { productId: 1, catalogId: 1, catalogSeenV: 1 } },
    )
    .toArray();
  if (links.length === 0) return [];
  const [items, products] = await Promise.all([
    db
      .collection(CATALOG_COL.items)
      .find(
        { _id: { $in: [...new Set(links.map((l) => l.catalogId))] } },
        { projection: { v: 1, brand: 1, packs: 1 } },
      )
      .toArray(),
    db
      .collection("products")
      .find(
        {
          storeId,
          deletedAt: null,
          _id: { $in: links.map((l) => l.productId) as never[] },
        },
        { projection: { name: 1, packs: 1 } },
      )
      .toArray(),
  ]);
  const itemById = new Map(items.map((i) => [String(i._id), i]));
  const productById = new Map(products.map((p) => [String(p._id), p]));
  const out: CatalogUpdateRow[] = [];
  for (const link of links) {
    const item = itemById.get(String(link.catalogId));
    const product = productById.get(String(link.productId));
    if (!item || !product) continue;
    const update = catalogUpdateOf({
      product: {
        name: String(product.name ?? ""),
        packs: product.packs as Array<{ unit: string; base: number }> | null,
      },
      catalogSeenV:
        typeof link.catalogSeenV === "number" ? link.catalogSeenV : null,
      item: {
        v: Number(item.v ?? 0),
        brand: String(item.brand ?? ""),
        packs: item.packs as CatalogPackFacts[] | null,
      },
    });
    if (update)
      out.push({
        productId: String(link.productId),
        catalogId: String(link.catalogId),
        update,
      });
  }
  return out.sort((a, b) =>
    a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0,
  );
}
