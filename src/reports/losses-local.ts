import type { StoreDB } from "@/db/local/db";
import { shopToday } from "@/db/local/queries/batches";
import type { ReturnDoc } from "@/db/local/types";
import { isSettlementDoc } from "@/lib/company-returns";
import { isWriteOff } from "@/lib/loss-register";
import { type DayRange, rangeBounds } from "./compute";
import {
  type InspectionReport,
  inspectionReport,
  type LossReport,
  lossRefs,
  lossReport,
} from "./losses";

/** The expired / damaged register of a period, read from this device (offline mode). */
export async function loadLosses(
  db: StoreDB,
  range: DayRange,
  timeZone: string,
): Promise<LossReport> {
  const { start, end } = rangeBounds(range, timeZone);
  const [movements, made] = await Promise.all([
    db.stockMovements
      .where("createdAt")
      .between(start, end, true, false)
      .filter((m) => isWriteOff(m))
      .toArray(),
    db.returns.where("createdAt").between(start, end, true, false).toArray(),
  ]);
  const returns: ReturnDoc[] = made.filter((r) => !isSettlementDoc(r));
  const refs = lossRefs(movements, returns);
  const [products, batches] = await Promise.all([
    db.products.bulkGet(refs.productIds),
    db.batches.bulkGet(refs.batchIds),
  ]);
  return lossReport({
    movements,
    returns,
    products: products.filter((p) => !!p),
    batches: batches.filter((b) => !!b),
  });
}

/** What is expired or set aside on the shelf today (for an inspection), from this device. */
export async function loadInspection(
  db: StoreDB,
  today?: string,
): Promise<InspectionReport> {
  const batches = await db.batches.filter((b) => b.qty > 0).toArray();
  const products = await db.products.bulkGet([
    ...new Set(batches.map((b) => b.productId)),
  ]);
  return inspectionReport({
    batches,
    products: products.filter((p) => !!p),
    today: today ?? (await shopToday(db)),
  });
}
