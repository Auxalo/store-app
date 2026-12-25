import type { StoreDB } from "@/db/local/db";
import { dayKey, rangeBounds } from "./compute";
import {
  olderSaleIds,
  type TurnoverReport,
  type TurnoverReturn,
  type TurnoverSale,
  turnoverDays,
  turnoverMonths,
} from "./turnover";

/** Turnover by month, read from this device (offline mode). */
export async function loadTurnover(
  db: StoreDB,
  timeZone: string,
  today = dayKey(Date.now(), timeZone),
): Promise<TurnoverReport> {
  const { start, end } = rangeBounds(turnoverDays(today), timeZone);
  // Two years of sales: only the few fields it needs of each are kept, one at a time.
  const sales: TurnoverSale[] = [];
  const returns: TurnoverReturn[] = [];
  await Promise.all([
    db.sales
      .where("createdAt")
      .between(start, end, true, false)
      .each(({ id, status, deletedAt, createdAt, total }) => {
        sales.push({ id, status, deletedAt, createdAt, total });
      }),
    db.returns
      .where("createdAt")
      .between(start, end, true, false)
      .each(({ kind, status, refId, createdAt, total }) => {
        if (kind === "sale")
          returns.push({ kind, status, refId, createdAt, total });
      }),
  ]);
  const older = (await db.sales.bulkGet(olderSaleIds(sales, returns))).filter(
    (s) => !!s,
  );
  return {
    today,
    months: turnoverMonths({ sales, returns, older, timeZone }),
  };
}
