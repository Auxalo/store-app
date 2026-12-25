import { addCatalogMiss, type CatalogMiss } from "@/lib/catalog-miss-log";
import { CATALOG_META, type CatalogDB } from "./db";

/**
 * The medicine searches that found nothing on this device (plan §4.5, Phase 5), for the operator to
 * see in the catalog page which words the search should learn. The last 200 (rules:
 * src/lib/catalog-miss-log.ts), in one record of the catalog's own database: it never leaves the
 * device, a new catalog keeps it, and signing out (clearShopData), "clear all data" or removing the
 * catalog deletes it.
 */

/** The log, newest first. */
export async function readCatalogMisses(db: CatalogDB): Promise<CatalogMiss[]> {
  const value = (await db.meta.get(CATALOG_META.misses))?.value;
  return Array.isArray(value) ? (value as CatalogMiss[]) : [];
}

/**
 * Notes a search that found nothing. Not one without a letter (a scanned barcode or a price says
 * nothing about the words), and nothing before a catalog has been downloaded.
 */
export async function noteCatalogMiss(
  db: CatalogDB,
  query: string,
  nowMs = Date.now(),
): Promise<void> {
  if (!/\p{L}/u.test(query)) return;
  await db.transaction("rw", db.meta, async () => {
    if (!(await db.meta.get(CATALOG_META.state))) return;
    const log = await readCatalogMisses(db);
    await db.meta.put({
      key: CATALOG_META.misses,
      value: addCatalogMiss(log, query, nowMs),
    });
  });
}

/** Empties the log ("clear the list" in the catalog page). */
export const clearCatalogMisses = (db: CatalogDB): Promise<void> =>
  db.meta.delete(CATALOG_META.misses);
