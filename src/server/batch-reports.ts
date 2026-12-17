import type { Db } from "mongodb";
import { todayYmd } from "@/lib/expiry";
import {
  type BatchReports,
  batchReports,
  type FlaggedPurchaseItem,
  hideBatchCost,
  type ReportBatch,
  type ReportProduct,
  type SaleException,
  saleExceptions,
} from "@/reports/batches";
import { storeTimeZone, type Viewer } from "./data/service";

/** How many flagged sales the exceptions list shows (newest first). */
const EXCEPTIONS_LIMIT = 200;

export interface ServerBatchReports extends BatchReports {
  /** Sales the server flagged when they arrived (expired batch, stale MRP, ...). */
  exceptions: SaleException[];
}

const empty = (today: string): ServerBatchReports => ({
  ...batchReports([], [], [], today),
  exceptions: [],
});

/**
 * The pharmacy's stock reports (online mode), from the same pure functions the device uses
 * (src/reports/batches.ts), so both give the same answer from the same records. A shop that has
 * never kept a batch nor a medicine record (a grocery) is answered from its store record alone
 * (one read, no batch query).
 * `now` is for tests.
 */
export async function serverBatchReports(
  db: Db,
  viewer: Viewer,
  now = Date.now(),
): Promise<ServerBatchReports> {
  const { storeId } = viewer;
  const timeZone = viewer.timeZone ?? (await storeTimeZone(db, storeId));
  const today = todayYmd(timeZone, now);
  const store = await db
    .collection<{
      _id: string;
      usesBatches?: boolean;
      hasPharmacyData?: boolean;
    }>("stores")
    .findOne(
      { _id: storeId },
      { projection: { usesBatches: 1, hasPharmacyData: 1 } },
    );
  // A pharmacy whose medicines were only added (quick-added at the counter, nothing bought yet) has
  // no batch, but its uncounted medicines and flagged sales still show, as on the device.
  if (store?.usesBatches !== true && store?.hasPharmacyData !== true)
    return empty(today);

  const [products, batches, purchases, sales] = await Promise.all([
    db
      .collection("products")
      .find(
        { storeId, trackBatch: true },
        {
          projection: {
            name: 1,
            nameBn: 1,
            stock: 1,
            purchasePrice: 1,
            mrp: 1,
            mrpPer: 1,
            trackBatch: 1,
            stockStatus: 1,
            deletedAt: 1,
          },
        },
      )
      .toArray(),
    db.collection("batches").find({ storeId }).toArray(),
    db
      .collection("purchases")
      .find(
        { storeId, status: { $ne: "voided" }, "items.flags": "mrpMismatch" },
        { projection: { items: 1 } },
      )
      .toArray(),
    db
      .collection("sales")
      .find(
        { storeId, "flags.0": { $exists: true } },
        { projection: { invoiceNo: 1, createdAt: 1, flags: 1 } },
      )
      .sort({ createdAt: -1 })
      .limit(EXCEPTIONS_LIMIT)
      .toArray(),
  ]);

  const reportProducts: ReportProduct[] = products.map((p) => ({
    id: String(p._id),
    name: p.name,
    nameBn: p.nameBn,
    stock: Number(p.stock ?? 0),
    purchasePrice: Number(p.purchasePrice ?? 0),
    mrp: p.mrp ?? null,
    mrpPer: p.mrpPer ?? null,
    trackBatch: p.trackBatch === true,
    stockStatus: p.stockStatus ?? null,
    deletedAt: p.deletedAt ?? null,
  }));
  const reportBatches = batches.map(
    ({ _id, ...b }) => ({ ...b, id: String(_id) }) as unknown as ReportBatch,
  );
  const flagged: FlaggedPurchaseItem[] = purchases.flatMap((p) =>
    (
      (p.items as Array<{
        productId: string;
        batchId?: string | null;
        flags?: string[];
      }>) ?? []
    )
      .filter((i) => (i.flags?.length ?? 0) > 0)
      .map((i) => ({
        purchaseId: String(p._id),
        productId: i.productId,
        batchId: i.batchId ?? null,
        flags: i.flags,
      })),
  );
  const reports: ServerBatchReports = {
    ...batchReports(reportProducts, reportBatches, flagged, today),
    exceptions: saleExceptions(
      sales.map((s) => ({
        id: String(s._id),
        invoiceNo: String(s.invoiceNo ?? ""),
        createdAt: String(s.createdAt ?? ""),
        flags: s.flags as string[],
      })),
    ),
  };
  return viewer.canSeeCost
    ? reports
    : { ...hideBatchCost(reports), exceptions: reports.exceptions };
}
