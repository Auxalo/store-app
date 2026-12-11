import type { StoreDB } from "@/db/local/db";
import { shopToday } from "@/db/local/queries/batches";
import {
  type BatchReports,
  batchReports,
  type SaleException,
  saleExceptions,
} from "./batches";
import { type DayRange, rangeBounds } from "./compute";

/**
 * The pharmacy's stock reports read from this device (offline mode): the same rules as the server
 * (src/reports/batches.ts). A shop without batches reads its batches table (empty) and its products
 * once, and gets empty reports.
 */
export async function loadBatchReports(
  db: StoreDB,
  today?: string,
): Promise<BatchReports> {
  const [products, batches, purchaseItems] = await Promise.all([
    db.products.filter((p) => !!p.trackBatch).toArray(),
    db.batches.toArray(),
    // Only lines the server flagged (an MRP higher than the batch's, a different expiry day).
    db.purchaseItems.filter((i) => (i.flags?.length ?? 0) > 0).toArray(),
  ]);
  return batchReports(
    products,
    batches,
    purchaseItems,
    today ?? (await shopToday(db)),
  );
}

/** Sales the server flagged, in a range of shop days, newest first ("ব্যতিক্রম"). */
export async function loadSaleExceptions(
  db: StoreDB,
  range: DayRange,
  timeZone: string,
): Promise<SaleException[]> {
  const { start, end } = rangeBounds(range, timeZone);
  const sales = await db.sales
    .where("createdAt")
    .between(start, end, true, false)
    .filter((s) => (s.flags?.length ?? 0) > 0)
    .toArray();
  return saleExceptions(sales);
}
