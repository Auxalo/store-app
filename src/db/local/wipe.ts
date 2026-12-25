import Dexie from "dexie";
import { CATALOG_DB_NAME } from "@/lib/catalog";
import type { StoreDB } from "./db";

/**
 * Removes the shop's data from this device after signing out: products, sales, customers, people
 * and their PIN checks, the queue, the cart, everything. Only the device's own identity and which
 * shop it belongs to are kept (a different shop signing in next then gets a new identity, and the
 * same shop simply downloads its data again). Nothing of one shop can be seen by the next person.
 * The medicine catalog is public registry data in its own database and is kept (see
 * clearDeviceData), but not the searches that found nothing in it: those are this shop's words.
 */
export async function clearShopData(db: StoreDB): Promise<void> {
  const keep = (
    await db.syncMeta.bulkGet(["deviceId", "deviceCode", "storeId"])
  ).filter((row): row is NonNullable<typeof row> => row !== undefined);
  await db.transaction("rw", db.tables, async () => {
    await Promise.all(db.tables.map((table) => table.clear()));
    await db.syncMeta.bulkPut(keep);
  });
  // (A grocery's device has no catalog, and gets none here.)
  if (await Dexie.exists(CATALOG_DB_NAME).catch(() => false)) {
    const { CATALOG_META, getCatalogDb } = await import(
      "@/features/pharmacy/catalog/db"
    );
    await getCatalogDb().meta.delete(CATALOG_META.misses);
  }
}

/**
 * "Clear all data" in the device settings: the shop's data AND what the device keeps for any shop,
 * the medicine catalog (its own database, which signing out keeps; plan §4.4). The next pharmacy
 * login downloads the catalog again.
 */
export async function clearDeviceData(db: StoreDB): Promise<void> {
  await clearShopData(db);
  const [{ deleteCatalogDb }, { useCatalogProgress }] = await Promise.all([
    import("@/features/pharmacy/catalog/db"),
    import("@/features/pharmacy/catalog/progress"),
  ]);
  await deleteCatalogDb();
  useCatalogProgress.getState().reset();
}

/** Work on this device that has not reached the server (waiting, failed or in conflict). */
export function unsentCount(db: StoreDB): Promise<number> {
  return db.outbox
    .where("status")
    .anyOf("pending", "syncing", "failed", "conflict")
    .count();
}
