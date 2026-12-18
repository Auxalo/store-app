import Dexie from "dexie";
import type { StoreDB } from "@/db/local/db";
import type { RxRecord, Sale } from "@/db/local/types";
import { pharmacyProductId } from "@/lib/catalog";
import type {
  RegisterMovement,
  RegisterPurchase,
  RegisterRxRecord,
} from "@/lib/registers";
import { rxRecordForViewer, rxRecordId } from "@/lib/rx";
import { rangeBounds } from "./compute";
import { withItems } from "./local";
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
} from "./registers";

/**
 * The pharmacy registers and profit report read from this device (offline mode): the same records
 * the server reads for the same question, handed to the same functions (src/reports/registers.ts).
 * Pharmacy screens only; a grocery never opens them.
 */

/** Who is looking: whether they may see patients (report.view). */
export interface RegisterViewer {
  canSeePatients: boolean;
  /** The catalog company's name (the purchase register's manufacturer), when the catalog is here. */
  companyName?: (companyId: string) => string | undefined;
}

async function batchesById(db: StoreDB, ids: string[]) {
  if (ids.length === 0) return new Map();
  const rows = await db.batches.bulkGet(ids);
  return batchInfoMap(rows.filter((b) => !!b));
}

const forViewer = (records: RxRecord[], viewer: RegisterViewer) =>
  records.map(
    (r) =>
      rxRecordForViewer(
        r,
        viewer.canSeePatients,
      ) as unknown as RegisterRxRecord,
  );

export async function loadRegister(
  db: StoreDB,
  params: RegisterParams,
  timeZone: string,
  viewer: RegisterViewer,
): Promise<RegisterReport> {
  const { start, end } = rangeBounds(params, timeZone);
  switch (params.kind) {
    case "antibiotic": {
      const sales = (await withItems(
        db,
        await db.sales
          .where("createdAt")
          .between(start, end, true, false)
          .toArray(),
      )) as unknown as RegisterSaleDoc[];
      const withAntibiotic = sales.filter((s) =>
        s.items.some((i) => i.ph?.rx === "antibiotic"),
      );
      const records = (
        await db.rxRecords.bulkGet(withAntibiotic.map((s) => rxRecordId(s.id)))
      ).filter((r): r is RxRecord => !!r);
      return antibioticReport({
        sales: withAntibiotic,
        rxRecords: forViewer(records, viewer),
        batches: await batchesById(db, batchIdsOf({ sales: withAntibiotic })),
      });
    }
    case "dispensing": {
      const records = await db.rxRecords
        .where("createdAt")
        .between(start, end, true, false)
        .toArray();
      const sales = (
        await db.sales.bulkGet([...new Set(records.map((r) => r.saleId))])
      ).filter((s): s is Sale => !!s);
      return dispensingReport({
        rxRecords: forViewer(records, viewer),
        sales,
      });
    }
    case "controlled": {
      const productId = params.productId ?? null;
      if (!productId)
        return controlledReport({
          productId: null,
          movements: [],
          before: 0,
          voidedSaleIds: new Set(),
        });
      const [earlier, movements] = await Promise.all([
        db.stockMovements
          .where("[productId+createdAt]")
          .between([productId, Dexie.minKey], [productId, start], true, false)
          .toArray(),
        db.stockMovements
          .where("[productId+createdAt]")
          .between([productId, start], [productId, end], true, false)
          .toArray(),
      ]);
      const rows = movements as unknown as RegisterMovement[];
      const sales = await db.sales.bulkGet(saleIdsOfMovements(rows));
      return controlledReport({
        productId,
        movements: rows,
        before: earlier.reduce((sum, m) => sum + m.qtyDelta, 0),
        voidedSaleIds: new Set(
          sales.filter((s) => s?.status === "voided").map((s) => s?.id ?? ""),
        ),
        batches: await batchesById(db, batchIdsOf({ movements: rows })),
      });
    }
    case "purchase": {
      const purchases = await db.purchases
        .where("date")
        .between(params.from, params.to, true, true)
        .toArray();
      const items =
        purchases.length > 0
          ? await db.purchaseItems
              .where("purchaseId")
              .anyOf(purchases.map((p) => p.id))
              .toArray()
          : [];
      const lineNo = (id: string) => Number(id.slice(id.lastIndexOf(":i") + 2));
      const withLines: RegisterPurchase[] = purchases.map((p) => ({
        ...p,
        items: items
          .filter((i) => i.purchaseId === p.id)
          .sort((a, b) => lineNo(a.id) - lineNo(b.id))
          .map((i) => ({ ...i, expiry: i.expiry ?? null })),
      }));
      const productIds = [...new Set(items.map((i) => i.productId))];
      const ph = await db.pharmacyProducts.bulkGet(
        productIds.map(pharmacyProductId),
      );
      const maker = new Map<string, string>();
      for (const p of ph) {
        if (!p) continue;
        const name =
          p.company?.trim() ||
          (p.companyId ? viewer.companyName?.(p.companyId) : undefined) ||
          "";
        maker.set(p.productId, name);
      }
      return purchaseReport({
        purchases: withLines,
        manufacturerOf: (id) => maker.get(id) ?? "",
        batches: await batchesById(db, batchIdsOf({ purchases: withLines })),
      });
    }
  }
}

/** Profit by company or product over a period (profit.view), from this device. */
export async function loadProfit(
  db: StoreDB,
  params: ProfitParams,
  timeZone: string,
): Promise<ProfitReport> {
  const { start, end } = rangeBounds(params, timeZone);
  const [sales, returns] = await Promise.all([
    db.sales.where("createdAt").between(start, end, true, false).toArray(),
    db.returns.where("createdAt").between(start, end, true, false).toArray(),
  ]);
  const inRange = await withItems(db, sales);
  const olderIds = olderReturnedSaleIds(inRange, returns);
  const older =
    olderIds.length > 0
      ? await withItems(
          db,
          (await db.sales.bulkGet(olderIds)).filter((s): s is Sale => !!s),
        )
      : [];
  const productIds = new Set<string>();
  for (const s of [...inRange, ...older])
    for (const i of s.items) productIds.add(i.productId);
  const pharmacy =
    params.by === "company"
      ? (
          await db.pharmacyProducts.bulkGet(
            [...productIds].map(pharmacyProductId),
          )
        ).filter((p) => !!p && !!companyKeyOf(p))
      : [];
  return profitReport({
    by: params.by,
    sales: inRange,
    returns,
    older,
    pharmacy: pharmacy.map((p) => ({
      productId: p?.productId ?? "",
      companyId: p?.companyId ?? null,
      company: p?.company ?? null,
    })),
  });
}
