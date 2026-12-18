import { fetchPage } from "@/data/online";
import { parseListParams } from "@/data/spec";
import { getLocalDb, type StoreDB } from "@/db/local/db";
import type { Batch, PharmacyProduct } from "@/db/local/types";
import { batchKey } from "@/lib/batches";
import { batchRecalled, pharmacyProductId } from "@/lib/catalog";
import type { CatalogDB } from "../catalog/db";
import { getCatalogDb } from "../catalog/db";
import { catalogFactsFor, counterRuleOf } from "../catalog/facts";

/**
 * Per product, the batches a catalog recall names (plan §4.7), for the counter's allocation: the
 * same view the sale command has (src/commands/local/sales.ts recalledBatches), so first expiry
 * first skips a recalled batch at the counter too, and the batch picker cannot pin one. Only the
 * products asked about are read (the cart's batched lines: none in a grocery cart).
 */
export type RecalledBatches = ReadonlyMap<
  string,
  (batch: Pick<Batch, "batchKey">) => boolean
>;

/** The pharmacy records of these products, from the device or the server. */
export async function recordsOf(
  productIds: readonly string[],
  mode: "online" | "offline",
  db: StoreDB,
): Promise<PharmacyProduct[]> {
  if (mode === "offline")
    return (
      await db.pharmacyProducts.bulkGet(productIds.map(pharmacyProductId))
    ).filter((r): r is PharmacyProduct => !!r && !r.deletedAt);
  const pages = await Promise.all(
    productIds.map((productId) =>
      fetchPage(
        "pharmacyProducts",
        parseListParams("pharmacyProducts", { productId }),
        null,
        1,
      ),
    ),
  );
  return pages
    .flatMap((p) => p.items as unknown as PharmacyProduct[])
    .filter((r) => !r.deletedAt);
}

export async function loadRecalledBatches(
  productIds: readonly string[],
  mode: "online" | "offline",
  dbs: { db?: StoreDB; catalogDb?: CatalogDB } = {},
): Promise<RecalledBatches> {
  const out = new Map<string, (batch: Pick<Batch, "batchKey">) => boolean>();
  if (productIds.length === 0) return out;
  const linked = (
    await recordsOf(productIds, mode, dbs.db ?? getLocalDb())
  ).filter((r) => !!r.catalogId);
  if (linked.length === 0) return out;
  const facts = await catalogFactsFor(
    dbs.catalogDb ?? getCatalogDb(),
    linked.map((r) => r.catalogId),
  );
  for (const ph of linked) {
    const item = ph.catalogId ? facts.items.get(ph.catalogId) : undefined;
    if (item && counterRuleOf(ph, facts) === "recalledBatches")
      out.set(ph.productId, (b) => batchRecalled(item, b.batchKey, batchKey));
  }
  return out;
}
