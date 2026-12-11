import { fefoCompare } from "@/lib/batches";
import { todayYmd } from "@/lib/expiry";
import { TIME_ZONE_SETTING_KEY, timeZoneOf } from "@/lib/time-zone";
import type { StoreDB } from "../db";
import { getMeta } from "../meta";
import type { Batch } from "../types";

/**
 * Batches on this device. Always read through the `productId` index and ordered in memory with the
 * shared FEFO comparator (there is deliberately no expiry index). A product without `trackBatch`
 * (every grocery item) has none, and nothing here is asked for it.
 */

/** One product's batches, first expiry first (merged ones included: pass `current` to drop them). */
export async function batchesOfProduct(
  db: StoreDB,
  productId: string,
  options: { current?: boolean } = {},
): Promise<Batch[]> {
  const rows = await db.batches.where("productId").equals(productId).toArray();
  return rows
    .filter((b) => !options.current || b.status !== "merged")
    .sort(fefoCompare);
}

/** Several products' batches at once, by product (products without any are absent). */
export async function batchesByProducts(
  db: StoreDB,
  productIds: Iterable<string>,
): Promise<Map<string, Batch[]>> {
  const ids = [...new Set(productIds)];
  const byProduct = new Map<string, Batch[]>();
  if (ids.length === 0) return byProduct;
  const rows = await db.batches.where("productId").anyOf(ids).toArray();
  for (const b of rows.sort(fefoCompare)) {
    const list = byProduct.get(b.productId) ?? [];
    list.push(b);
    byProduct.set(b.productId, list);
  }
  return byProduct;
}

/** The shop's time zone as this device knows it (the default when the setting is not there). */
export async function shopTimeZone(db: StoreDB): Promise<string> {
  return timeZoneOf((await db.settings.get(TIME_ZONE_SETTING_KEY))?.value);
}

/**
 * Today in the shop ("YYYY-MM-DD"): the shop's time zone (never the device's), and the server's
 * clock as last measured (the device clock corrected by the offset seen at the last sync).
 */
export async function shopToday(
  db: StoreDB,
  nowMs: number = Date.now(),
): Promise<string> {
  const offset = (await getMeta(db, "clockOffsetMs")) ?? 0;
  return todayYmd(
    await shopTimeZone(db),
    nowMs + (Number.isFinite(offset) ? offset : 0),
  );
}
