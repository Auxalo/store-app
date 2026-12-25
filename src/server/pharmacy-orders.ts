import type { Db } from "mongodb";
import type { BatchRow } from "@/lib/batches";
import { todayYmd } from "@/lib/expiry";
import {
  buildTodaysOrder,
  type OrderGroup,
  type OrderShortListRow,
  type OrderSupplier,
  type ReorderLine,
} from "@/lib/reorder";
import {
  NO_REORDER_CATALOG,
  orderShortListRows,
  type ReorderCatalog,
  type ReorderPharmacy,
  type ReorderProduct,
  reorderFrom,
  reorderRows,
  type ShortListOrderRow,
} from "@/reports/reorder";
import { CATALOG_COL } from "./catalog/store";
import { storeTimeZone, type Viewer } from "./data/service";

/**
 * "আজকের অর্ডার" (today's order, plan §7.6, Phase 3) in online mode: the reorder list, the short
 * list's rows still wanted and the suppliers by company, from MongoDB, handed to the same pure
 * functions the device uses (src/reports/reorder.ts, src/lib/reorder.ts), so both modes give the
 * same lines (src/reports/__tests__/ordering-parity.test.ts). The catalog's generic, strength, form
 * and company come from the server's copy of the catalog (the device reads its own). Every query
 * names the shop (the catalog is global); a shop that never had pharmacy data or batches answers
 * from its store record alone (one read).
 */

export interface TodaysOrder {
  /** The shop's day ("YYYY-MM-DD"): what "sellable" was judged against. */
  today: string;
  /** The reorder list (low stock, by generic), by company. */
  reorder: ReorderLine[];
  /** The short list's rows still wanted (open or ordered), with their company and box. */
  shortList: OrderShortListRow[];
  /** Suppliers who name the companies they bring (supplier.companyIds). */
  suppliers: OrderSupplier[];
  /** Short list + reorder, one line per product, grouped by company with its suppliers. */
  groups: OrderGroup[];
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The catalog items and companies these records name, as the reorder rules read them. */
export async function serverReorderCatalog(
  db: Db,
  catalogIds: Iterable<string | null | undefined>,
  companyIds: Iterable<string | null | undefined>,
): Promise<ReorderCatalog> {
  const ids = [...new Set([...catalogIds].filter((x): x is string => !!x))];
  const items =
    ids.length > 0
      ? await db
          .collection<{
            _id: string;
            genericText?: string;
            strength?: string;
            formId?: string;
            companyId?: string;
          }>(CATALOG_COL.items)
          .find(
            { _id: { $in: ids } },
            {
              projection: {
                genericText: 1,
                strength: 1,
                formId: 1,
                companyId: 1,
              },
            },
          )
          .toArray()
      : [];
  const companies = [
    ...new Set(
      [...items.map((i) => i.companyId), ...companyIds].filter(
        (x): x is string => !!x,
      ),
    ),
  ];
  const names = new Map<string, string>();
  if (companies.length > 0)
    for (const c of await db
      .collection<{ _id: string; name?: string }>(CATALOG_COL.companies)
      .find({ _id: { $in: companies } }, { projection: { name: 1 } })
      .toArray())
      names.set(c._id, str(c.name));
  if (items.length === 0 && names.size === 0) return NO_REORDER_CATALOG;
  const byId = new Map(items.map((i) => [i._id, i]));
  return {
    item: (id) => byId.get(id),
    companyName: (id) => names.get(id) ?? "",
  };
}

export async function serverTodaysOrder(
  db: Db,
  viewer: Viewer,
  nowMs = Date.now(),
): Promise<TodaysOrder> {
  const { storeId } = viewer;
  const timeZone = viewer.timeZone ?? (await storeTimeZone(db, storeId));
  const today = todayYmd(timeZone, nowMs);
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
  if (store?.hasPharmacyData !== true && store?.usesBatches !== true)
    return { today, reorder: [], shortList: [], suppliers: [], groups: [] };

  const [products, pharmacy, batches, wanted, suppliers] = await Promise.all([
    db
      .collection("products")
      .find(
        { storeId, deletedAt: null },
        {
          projection: {
            name: 1,
            stock: 1,
            lowStockThreshold: 1,
            packs: 1,
            trackBatch: 1,
            isActive: 1,
            replacedBy: 1,
          },
        },
      )
      .toArray(),
    db
      .collection("pharmacyProducts")
      .find(
        { storeId, deletedAt: null },
        {
          projection: {
            productId: 1,
            catalogId: 1,
            companyId: 1,
            company: 1,
            generic: 1,
            strength: 1,
            form: 1,
            formId: 1,
          },
        },
      )
      .toArray(),
    db
      .collection("batches")
      .find(
        { storeId, qty: { $ne: 0 }, status: { $ne: "merged" } },
        {
          projection: {
            productId: 1,
            qty: 1,
            status: 1,
            expiry: 1,
            receivedAt: 1,
          },
        },
      )
      .toArray(),
    db
      .collection("shortList")
      .find({
        storeId,
        status: { $in: ["open", "ordered"] },
        deletedAt: null,
      })
      .sort({ createdAt: 1, _id: 1 })
      .toArray(),
    db
      .collection<{ _id: string; name?: string; companyIds?: string[] }>(
        "suppliers",
      )
      .find(
        { storeId, deletedAt: null, "companyIds.0": { $exists: true } },
        { projection: { name: 1, companyIds: 1 } },
      )
      .toArray(),
  ]);

  const rows = reorderRows(
    products.map(
      (p): ReorderProduct => ({
        id: String(p._id),
        name: str(p.name),
        stock: Number(p.stock ?? 0),
        lowStockThreshold: Number(p.lowStockThreshold ?? 0),
        packs: (p.packs as ReorderProduct["packs"]) ?? null,
        trackBatch: p.trackBatch === true,
        isActive: p.isActive as boolean | undefined,
        replacedBy: (p.replacedBy as string | null | undefined) ?? null,
      }),
    ),
    batches.map((b) => ({ ...b, id: String(b._id) }) as unknown as BatchRow),
    pharmacy as unknown as ReorderPharmacy[],
    today,
  );
  const shortRows = wanted.map(
    (r) => ({ ...r, id: String(r._id) }) as unknown as ShortListOrderRow,
  );
  const catalog = await serverReorderCatalog(
    db,
    [...rows.map((r) => r.catalogId), ...shortRows.map((r) => r.catalogId)],
    [...rows.map((r) => r.companyId), ...shortRows.map((r) => r.companyId)],
  );
  const reorder = reorderFrom(rows, catalog);
  const shortList = orderShortListRows(shortRows, rows, catalog);
  const orderSuppliers: OrderSupplier[] = suppliers.map((s) => ({
    id: s._id,
    name: str(s.name),
    companyIds: s.companyIds ?? [],
  }));
  return {
    today,
    reorder,
    shortList,
    suppliers: orderSuppliers,
    groups: buildTodaysOrder({
      reorder,
      shortList,
      suppliers: orderSuppliers,
    }),
  };
}
