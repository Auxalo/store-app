import type { StoreDB } from "@/db/local/db";
import { shopToday } from "@/db/local/queries/batches";
import { type ReorderRow, reorderRows } from "./reorder";

/**
 * The reorder rows read from this device (offline mode): the same rules as the server
 * (src/reports/reorder.ts). Reads the products, the batches and the pharmacy records once.
 */
export async function loadReorderRows(
  db: StoreDB,
  today?: string,
): Promise<ReorderRow[]> {
  const [products, batches, pharmacy] = await Promise.all([
    db.products.toArray(),
    db.batches.toArray(),
    db.pharmacyProducts.toArray(),
  ]);
  return reorderRows(
    products,
    batches,
    pharmacy,
    today ?? (await shopToday(db)),
  );
}
