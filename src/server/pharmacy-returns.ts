import type { Db } from "mongodb";
import type { MoneyStuck } from "@/lib/company-returns";
import { todayYmd } from "@/lib/expiry";
import type { LossMovement, LossReturn } from "@/lib/loss-register";
import {
  type CompanyReturnBuilder,
  companyReturnBuilder,
  moneyStuckReport,
} from "@/reports/company-returns";
import { type DayRange, rangeBounds } from "@/reports/compute";
import {
  type InspectionReport,
  inspectionReport,
  type LossReport,
  lossRefs,
  lossReport,
} from "@/reports/losses";
import { WRITE_OFF_REASONS } from "@/schemas/batch";
import { storeTimeZone, type Viewer } from "./data/service";
import { serverReorderCatalog } from "./pharmacy-orders";

/**
 * Company returns and losses (plan §9.3, §10, Phase 4) in online mode, from MongoDB through the
 * same pure functions the device uses (src/reports/company-returns.ts, losses.ts), so both modes
 * give the same answer from the same records. Every query names the shop (the medicine catalog is
 * global). A shop that never had pharmacy data or batches (a grocery) is answered from its store
 * record alone. `nowMs` is for tests.
 */

type Plain<T> = T & { id: string };

const plain = <T>({ _id, ...rest }: Record<string, unknown>) =>
  ({ ...rest, id: String(_id) }) as Plain<T>;

/** The shop's day and time zone, or null when it has nothing these reports read. */
async function pharmacyShop(db: Db, viewer: Viewer, nowMs: number) {
  const timeZone = viewer.timeZone ?? (await storeTimeZone(db, viewer.storeId));
  const store = await db
    .collection<{
      _id: string;
      usesBatches?: boolean;
      hasPharmacyData?: boolean;
    }>("stores")
    .findOne(
      { _id: viewer.storeId },
      { projection: { usesBatches: 1, hasPharmacyData: 1 } },
    );
  return {
    timeZone,
    today: todayYmd(timeZone, nowMs),
    hasData: store?.usesBatches === true || store?.hasPharmacyData === true,
  };
}

const inIds = (ids: readonly string[]) => ({ $in: ids as never[] });

/** The company-return builder: what may go back today, by manufacturer and supplier. */
export async function serverCompanyReturns(
  db: Db,
  viewer: Viewer,
  nowMs = Date.now(),
): Promise<CompanyReturnBuilder> {
  const { storeId } = viewer;
  const { today, hasData } = await pharmacyShop(db, viewer, nowMs);
  if (!hasData) return { today, groups: [] };
  const [batches, suppliers] = await Promise.all([
    db
      .collection("batches")
      .find({ storeId, qty: { $ne: 0 }, status: { $ne: "merged" } })
      .toArray(),
    db
      .collection("suppliers")
      .find(
        { storeId, deletedAt: null },
        { projection: { name: 1, companyIds: 1 } },
      )
      .toArray(),
  ]);
  const productIds = [...new Set(batches.map((b) => String(b.productId)))];
  if (productIds.length === 0) return { today, groups: [] };
  const [products, pharmacy] = await Promise.all([
    db
      .collection("products")
      .find(
        { storeId, _id: inIds(productIds) },
        {
          projection: {
            name: 1,
            unit: 1,
            packs: 1,
            purchasePrice: 1,
            deletedAt: 1,
          },
        },
      )
      .toArray(),
    db
      .collection("pharmacyProducts")
      .find(
        { storeId, productId: { $in: productIds } },
        {
          projection: {
            productId: 1,
            catalogId: 1,
            companyId: 1,
            company: 1,
            deletedAt: 1,
          },
        },
      )
      .toArray(),
  ]);
  const catalog = await serverReorderCatalog(
    db,
    pharmacy.map((p) => p.catalogId as string | null),
    pharmacy.map((p) => p.companyId as string | null),
  );
  type Input = Parameters<typeof companyReturnBuilder>[0];
  const report = companyReturnBuilder({
    batches: batches.map((b) => plain<Input["batches"][number]>(b)),
    products: products.map((p) => plain<Input["products"][number]>(p)),
    pharmacy: pharmacy.map((p) => plain<Input["pharmacy"][number]>(p)),
    suppliers: suppliers.map((s) => plain<Input["suppliers"][number]>(s)),
    catalog,
    today,
  });
  // What goods cost is not for everyone (as in every list).
  return viewer.canSeeCost
    ? report
    : {
        ...report,
        groups: report.groups.map((g) => ({
          ...g,
          value: 0,
          lines: g.lines.map((l) => ({ ...l, value: 0 })),
        })),
      };
}

/** "আটকে থাকা টাকা": the company returns not settled yet, by company and by age. */
export async function serverMoneyStuck(
  db: Db,
  viewer: Viewer,
  nowMs = Date.now(),
): Promise<MoneyStuck> {
  const { today, timeZone, hasData } = await pharmacyShop(db, viewer, nowMs);
  const later = hasData
    ? await db
        .collection("returns")
        .find(
          {
            storeId: viewer.storeId,
            kind: "purchase",
            settlement: "later",
            status: { $ne: "voided" },
          },
          { projection: { lines: 0 } },
        )
        .toArray()
    : [];
  const settlements =
    later.length > 0
      ? await db
          .collection("returns")
          .find({
            storeId: viewer.storeId,
            kind: "settlement",
            refId: { $in: later.map((r) => String(r._id)) },
          })
          .toArray()
      : [];
  return moneyStuckReport({
    returns: [...later, ...settlements].map((r) => plain<object>(r)),
    today,
    timeZone,
  });
}

/** The expired / damaged register of a period. */
export async function serverLosses(
  db: Db,
  viewer: Viewer,
  range: DayRange,
): Promise<LossReport> {
  const { storeId } = viewer;
  const { timeZone, hasData } = await pharmacyShop(db, viewer, Date.now());
  if (!hasData)
    return lossReport({
      movements: [],
      returns: [],
      batches: [],
      products: [],
    });
  const { start, end } = rangeBounds(range, timeZone);
  const created = { storeId, createdAt: { $gte: start, $lt: end } };
  const [movements, returns] = await Promise.all([
    db
      .collection("stockMovements")
      .find({
        ...created,
        qtyDelta: { $lt: 0 },
        $or: [{ type: "damage" }, { reason: { $in: [...WRITE_OFF_REASONS] } }],
      })
      .toArray(),
    db
      .collection("returns")
      .find({ ...created, kind: { $ne: "settlement" } })
      .toArray(),
  ]);
  const moved = movements.map((m) => plain<LossMovement>(m));
  const made = returns.map((r) => plain<LossReturn>(r));
  const refs = lossRefs(moved, made);
  const [products, batches] = await Promise.all([
    refs.productIds.length > 0
      ? db
          .collection("products")
          .find(
            { storeId, _id: inIds(refs.productIds) },
            { projection: { name: 1 } },
          )
          .toArray()
      : [],
    refs.batchIds.length > 0
      ? db
          .collection("batches")
          .find(
            { storeId, _id: inIds(refs.batchIds) },
            { projection: { batchNo: 1, expiry: 1 } },
          )
          .toArray()
      : [],
  ]);
  const report = lossReport({
    movements: moved,
    returns: made,
    products: products.map((p) => plain<{ name: string }>(p)),
    batches: batches.map((b) => plain<{ batchNo: string; expiry: string }>(b)),
  });
  if (viewer.canSeeCost) return report;
  // A write-off's and a company return's values are what the goods cost.
  return {
    rows: report.rows.map((r) =>
      r.kind === "discard" ? r : { ...r, value: 0 },
    ),
    totals: {
      ...report.totals,
      writeOff: { ...report.totals.writeOff, value: 0 },
      companyReturn: { ...report.totals.companyReturn, value: 0 },
    },
  };
}

/** What is expired or set aside on the shelf today, to print for an inspection. */
export async function serverInspection(
  db: Db,
  viewer: Viewer,
  nowMs = Date.now(),
): Promise<InspectionReport> {
  const { storeId } = viewer;
  const { today, hasData } = await pharmacyShop(db, viewer, nowMs);
  if (!hasData) return { today, rows: [] };
  type Input = Parameters<typeof inspectionReport>[0];
  const batches = (
    await db
      .collection("batches")
      .find({
        storeId,
        qty: { $gt: 0 },
        $or: [
          { expiry: { $lte: today } },
          { status: { $in: ["quarantined", "recalled"] } },
          { quarantineOf: { $type: "string" } },
        ],
      })
      .toArray()
  ).map((b) => plain<Input["batches"][number]>(b));
  const productIds = [...new Set(batches.map((b) => b.productId))];
  const products =
    productIds.length > 0
      ? await db
          .collection("products")
          .find(
            { storeId, _id: inIds(productIds) },
            { projection: { name: 1 } },
          )
          .toArray()
      : [];
  return inspectionReport({
    batches,
    products: products.map((p) => plain<{ name: string }>(p)),
    today,
  });
}
