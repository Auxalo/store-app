import type { Db, Document } from "mongodb";
import { pharmacyProductId } from "@/lib/catalog";
import type {
  ProfitReturn,
  ProfitSale,
  RegisterMovement,
  RegisterPurchase,
  RegisterRxRecord,
} from "@/lib/registers";
import { type RxRecordFields, rxRecordForViewer, rxRecordId } from "@/lib/rx";
import { rangeBounds } from "@/reports/compute";
import {
  antibioticReport,
  batchIdsOf,
  batchInfoMap,
  companyKeyOf,
  controlledReport,
  dispensingReport,
  olderReturnedSaleIds,
  type ProfitParams,
  type ProfitReport,
  profitReport,
  purchaseReport,
  type RegisterParams,
  type RegisterReport,
  type RegisterSaleDoc,
  saleIdsOfMovements,
} from "@/reports/registers";
import { CATALOG_COL } from "./catalog/store";
import { storeTimeZone, type Viewer } from "./data/service";

/**
 * The pharmacy registers and profit by company / product in online mode (plan §10, Phase 2): the
 * same records the device reads for the same question (src/reports/registers-local.ts), from
 * MongoDB, handed to the same functions (src/reports/registers.ts), so both modes give the same
 * rows. Every query names the shop. A shop that never had pharmacy data answers from its store
 * record alone (one read): a grocery never opens these screens, but a stray request costs nothing.
 */

/** A stored record as the device holds it (`_id` → `id`, no shop). */
function plain<T>(doc: Document): T {
  const { _id, storeId: _store, searchWords: _w, ...rest } = doc;
  return { ...rest, id: String(_id) } as T;
}

async function hasPharmacyData(db: Db, storeId: string): Promise<boolean> {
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
  return store?.usesBatches === true || store?.hasPharmacyData === true;
}

async function batchesById(db: Db, storeId: string, ids: string[]) {
  if (ids.length === 0) return new Map();
  const rows = await db
    .collection("batches")
    .find(
      { storeId, _id: { $in: ids as never[] } },
      { projection: { batchNo: 1, expiry: 1 } },
    )
    .toArray();
  return batchInfoMap(
    rows.map((b) => ({
      id: String(b._id),
      batchNo: String(b.batchNo ?? ""),
      expiry: String(b.expiry ?? ""),
    })),
  );
}

const emptyRegister = (params: RegisterParams): RegisterReport =>
  params.kind === "controlled"
    ? {
        kind: "controlled",
        productId: params.productId ?? null,
        openingBalance: 0,
        rows: [],
      }
    : { kind: params.kind, rows: [] };

/** One register for a period (report.view). Patients only for a viewer who may see them. */
export async function serverRegister(
  db: Db,
  viewer: Viewer,
  params: RegisterParams,
): Promise<RegisterReport> {
  const { storeId } = viewer;
  if (!(await hasPharmacyData(db, storeId))) return emptyRegister(params);
  const timeZone = viewer.timeZone ?? (await storeTimeZone(db, storeId));
  const { start, end } = rangeBounds(params, timeZone);
  const created = { $gte: start, $lt: end };
  const forViewer = (records: Document[]) =>
    records.map(
      (r) =>
        rxRecordForViewer(
          plain<RxRecordFields>(r),
          viewer.canSeePatients === true,
        ) as unknown as RegisterRxRecord,
    );

  switch (params.kind) {
    case "antibiotic": {
      const sales = (
        await db
          .collection("sales")
          .find({ storeId, createdAt: created, "items.ph.rx": "antibiotic" })
          .toArray()
      ).map((s) => plain<RegisterSaleDoc>(s));
      const records =
        sales.length > 0
          ? await db
              .collection("rxRecords")
              .find({
                storeId,
                _id: { $in: sales.map((s) => rxRecordId(s.id)) as never[] },
              })
              .toArray()
          : [];
      return antibioticReport({
        sales,
        rxRecords: forViewer(records),
        batches: await batchesById(db, storeId, batchIdsOf({ sales })),
      });
    }
    case "dispensing": {
      const records = await db
        .collection("rxRecords")
        .find({ storeId, createdAt: created })
        .toArray();
      const saleIds = [...new Set(records.map((r) => String(r.saleId)))];
      const sales =
        saleIds.length > 0
          ? await db
              .collection("sales")
              .find(
                { storeId, _id: { $in: saleIds as never[] } },
                { projection: { status: 1, flags: 1 } },
              )
              .toArray()
          : [];
      return dispensingReport({
        rxRecords: forViewer(records),
        sales: sales.map((s) => ({
          id: String(s._id),
          status: s.status as string | undefined,
          flags: s.flags as string[] | undefined,
        })),
      });
    }
    case "controlled": {
      const productId = params.productId ?? null;
      if (!productId) return emptyRegister(params);
      const movementsOf = db.collection("stockMovements");
      const [before, found] = await Promise.all([
        movementsOf
          .aggregate<{ sum: number }>([
            { $match: { storeId, productId, createdAt: { $lt: start } } },
            { $group: { _id: null, sum: { $sum: "$qtyDelta" } } },
          ])
          .toArray(),
        movementsOf.find({ storeId, productId, createdAt: created }).toArray(),
      ]);
      const movements = found.map((m) => plain<RegisterMovement>(m));
      const saleIds = saleIdsOfMovements(movements);
      const voided =
        saleIds.length > 0
          ? await db
              .collection("sales")
              .find(
                {
                  storeId,
                  _id: { $in: saleIds as never[] },
                  status: "voided",
                },
                { projection: { _id: 1 } },
              )
              .toArray()
          : [];
      return controlledReport({
        productId,
        movements,
        before: Number(before[0]?.sum ?? 0),
        voidedSaleIds: new Set(voided.map((s) => String(s._id))),
        batches: await batchesById(db, storeId, batchIdsOf({ movements })),
      });
    }
    case "purchase": {
      const purchases = (
        await db
          .collection("purchases")
          .find({ storeId, date: { $gte: params.from, $lte: params.to } })
          .toArray()
      ).map((p) => {
        const doc = plain<RegisterPurchase>(p);
        return {
          ...doc,
          items: (doc.items ?? []).map((i) => ({
            ...i,
            expiry: i.expiry ?? null,
          })),
        };
      });
      const maker = await manufacturers(
        db,
        storeId,
        purchases.flatMap((p) => p.items.map((i) => i.productId)),
      );
      return purchaseReport({
        purchases,
        manufacturerOf: (id) => maker.get(id) ?? "",
        batches: await batchesById(db, storeId, batchIdsOf({ purchases })),
      });
    }
  }
}

/**
 * Each medicine's manufacturer, as the device shows it: the company the shop typed, else the
 * catalog company's name.
 */
async function manufacturers(
  db: Db,
  storeId: string,
  productIds: string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(productIds)];
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const ph = await db
    .collection("pharmacyProducts")
    .find(
      { storeId, _id: { $in: ids.map(pharmacyProductId) as never[] } },
      { projection: { productId: 1, company: 1, companyId: 1 } },
    )
    .toArray();
  const companyIds = [
    ...new Set(
      ph
        .filter((p) => !String(p.company ?? "").trim() && p.companyId)
        .map((p) => String(p.companyId)),
    ),
  ];
  const names = new Map<string, string>();
  if (companyIds.length > 0)
    for (const c of await db
      .collection(CATALOG_COL.companies)
      .find(
        { _id: { $in: companyIds as never[] } },
        { projection: { name: 1 } },
      )
      .toArray())
      names.set(String(c._id), String(c.name ?? ""));
  for (const p of ph)
    out.set(
      String(p.productId),
      String(p.company ?? "").trim() ||
        (p.companyId ? (names.get(String(p.companyId)) ?? "") : ""),
    );
  return out;
}

/** What the profit report reads of a sale (its lines inside). */
const PROFIT_SALE_FIELDS = {
  status: 1,
  deletedAt: 1,
  discount: 1,
  "items.productId": 1,
  "items.productName": 1,
  "items.qty": 1,
  "items.factor": 1,
  "items.listPrice": 1,
  "items.unitCost": 1,
  "items.lineTotal": 1,
} as const;

/** Profit by company or product for a period (profit.view). */
export async function serverProfit(
  db: Db,
  viewer: Viewer,
  params: ProfitParams,
): Promise<ProfitReport> {
  const { storeId } = viewer;
  const timeZone = viewer.timeZone ?? (await storeTimeZone(db, storeId));
  const { start, end } = rangeBounds(params, timeZone);
  const created = { storeId, createdAt: { $gte: start, $lt: end } };
  const [salesFound, returnsFound] = await Promise.all([
    db
      .collection("sales")
      .find(created, { projection: PROFIT_SALE_FIELDS })
      .toArray(),
    db.collection("returns").find(created).toArray(),
  ]);
  const sales = salesFound.map((s) => plain<ProfitSale>(s));
  const returns = returnsFound.map((r) => plain<ProfitReturn>(r));
  const olderIds = olderReturnedSaleIds(sales, returns);
  const older =
    olderIds.length > 0
      ? (
          await db
            .collection("sales")
            .find(
              { storeId, _id: { $in: olderIds as never[] } },
              { projection: PROFIT_SALE_FIELDS },
            )
            .toArray()
        ).map((s) => plain<ProfitSale>(s))
      : [];
  const productIds = new Set<string>();
  for (const s of [...sales, ...older])
    for (const i of s.items ?? []) productIds.add(i.productId);
  const pharmacy =
    params.by === "company" && productIds.size > 0
      ? (
          await db
            .collection("pharmacyProducts")
            .find(
              {
                storeId,
                _id: { $in: [...productIds].map(pharmacyProductId) as never[] },
              },
              { projection: { productId: 1, companyId: 1, company: 1 } },
            )
            .toArray()
        )
          .map((p) => ({
            productId: String(p.productId),
            companyId: (p.companyId as string | undefined) ?? null,
            company: (p.company as string | undefined) ?? null,
          }))
          .filter((p) => !!companyKeyOf(p))
      : [];
  return profitReport({ by: params.by, sales, returns, older, pharmacy });
}
