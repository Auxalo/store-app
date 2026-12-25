import type { Db, Document } from "mongodb";
import type { PharmacyProduct, Product } from "@/db/local/types";
import { catalogReviewRows } from "@/lib/catalog-review";
import type { CatalogReviewReport } from "@/reports/catalog-review";
import { dayKey, rangeBounds } from "@/reports/compute";
import {
  type TurnoverReport,
  type TurnoverReturn,
  type TurnoverSale,
  turnoverDays,
  turnoverMonths,
} from "@/reports/turnover";
import { storeTimeZone, type Viewer } from "./data/service";

/**
 * The pharmacy's information reports in online mode (plan §10, Phase 5): turnover next to the VAT
 * line, and the "not in catalog" review list. The device works out the same answers from its own
 * records with the same functions (src/reports/turnover-local.ts, catalog-review-local.ts).
 */

/** What the last answers were, by shop, day and change counter (a shop's reports rarely change). */
const turnoverCache = new Map<
  string,
  { head: number; report: TurnoverReport }
>();
const TURNOVER_CACHE_ENTRIES = 60;

/**
 * Turnover by month, 23 months back. Two years of a busy shop is hundreds of thousands of sales, so
 * the database adds each month up itself; each month then goes through the shared function as one
 * sale of its total. Kept until anything changes in the shop, like the other long reports.
 */
export async function serverTurnover(
  db: Db,
  viewer: Pick<Viewer, "storeId" | "timeZone">,
  now: number = Date.now(),
): Promise<TurnoverReport> {
  const { storeId } = viewer;
  const timeZone = viewer.timeZone ?? (await storeTimeZone(db, storeId));
  const today = dayKey(now, timeZone);
  const store = await db
    .collection<{ _id: string; syncSeq?: number }>("stores")
    .findOne({ _id: storeId }, { projection: { syncSeq: 1 } });
  const head = store?.syncSeq ?? 0;
  const key = `${storeId}|${today}|${timeZone}`;
  const hit = turnoverCache.get(key);
  if (hit && hit.head === head) return hit.report;

  const { start, end } = rangeBounds(turnoverDays(today), timeZone);
  const created = { storeId, createdAt: { $gte: start, $lt: end } };
  const [byMonth, returns] = await Promise.all([
    db
      .collection("sales")
      .aggregate<{ _id: string; total: number; createdAt: string }>([
        { $match: { ...created, status: "active", deletedAt: null } },
        {
          $group: {
            _id: {
              $dateToString: {
                date: { $toDate: "$createdAt" },
                format: "%Y-%m",
                timezone: timeZone,
              },
            },
            total: { $sum: "$total" },
            createdAt: { $min: "$createdAt" },
          },
        },
      ])
      .toArray(),
    db
      .collection("returns")
      .find(
        { ...created, kind: "sale" },
        {
          projection: { kind: 1, status: 1, refId: 1, createdAt: 1, total: 1 },
        },
      )
      .toArray(),
  ]);
  // A return of a cancelled sale counts for nothing: the status of every sale returned.
  const returned = [...new Set(returns.map((r) => String(r.refId)))];
  const statuses =
    returned.length > 0
      ? await db
          .collection("sales")
          .find(
            { storeId, _id: { $in: returned as never[] } },
            { projection: { status: 1 } },
          )
          .toArray()
      : [];
  const report: TurnoverReport = {
    today,
    months: turnoverMonths({
      sales: byMonth.map(
        (m): TurnoverSale => ({
          id: `month:${m._id}`,
          status: "active",
          createdAt: m.createdAt,
          total: m.total,
        }),
      ),
      returns: returns as unknown as TurnoverReturn[],
      older: statuses.map((s) => ({
        id: String(s._id),
        status: String(s.status),
      })),
      timeZone,
    }),
  };
  turnoverCache.delete(key);
  turnoverCache.set(key, { head, report });
  if (turnoverCache.size > TURNOVER_CACHE_ENTRIES)
    turnoverCache.delete(turnoverCache.keys().next().value as string);
  return report;
}

const withId = <T>(doc: Document): T =>
  ({ ...doc, id: String(doc._id) }) as unknown as T;

/** The "not in catalog" review list: two reads, only of medicines that need a look. */
export async function serverCatalogReview(
  db: Db,
  storeId: string,
): Promise<CatalogReviewReport> {
  const pharmacy = await db
    .collection("pharmacyProducts")
    .find(
      {
        storeId,
        deletedAt: null,
        $or: [
          { review: true },
          { catalogId: { $in: [null, ""] }, customOk: { $ne: true } },
        ],
      },
      {
        projection: {
          productId: 1,
          catalogId: 1,
          review: 1,
          customOk: 1,
          generic: 1,
          company: 1,
          createdAt: 1,
          createdBy: 1,
        },
      },
    )
    .toArray();
  if (pharmacy.length === 0) return { rows: [] };
  const products = await db
    .collection("products")
    .find(
      { storeId, _id: { $in: pharmacy.map((p) => p.productId) as never[] } },
      {
        projection: {
          name: 1,
          nameBn: 1,
          stock: 1,
          isActive: 1,
          replacedBy: 1,
          deletedAt: 1,
        },
      },
    )
    .toArray();
  return {
    rows: catalogReviewRows(
      products.map((p) => withId<Product>(p)),
      pharmacy.map((p) => withId<PharmacyProduct>(p)),
    ),
  };
}
