import { type BatchRow, sellableQty } from "@/lib/batches";
import {
  type OrderShortListRow,
  type ReorderCandidate,
  type ReorderLine,
  reorderList,
} from "@/lib/reorder";

/**
 * The stock side of the reorder list and "আজকের অর্ডার" (today's order, plan §7.6, Phase 3). Pure,
 * so the device (offline mode, src/reports/reorder-local.ts) and the server (online mode) work out
 * the same rows from the same records; a parity test holds them to it.
 *
 * Two steps, because the medicine catalog lives on the device only:
 *   1. {@link reorderRows}: per product, what may be sold today (sellable batches + pool), its
 *      threshold, its box and its own pharmacy facts. Device or server.
 *   2. {@link reorderCandidates}: the generic, strength, form and company filled in from the
 *      catalog (a {@link ReorderCatalog} the device reads), then src/lib/reorder.ts decides.
 * Quantities are milli base units.
 */

/** What the rows read of a product. */
export interface ReorderProduct {
  id: string;
  name: string;
  stock: number;
  lowStockThreshold?: number | null;
  packs?: ReadonlyArray<{ base: number }> | null;
  trackBatch?: boolean | null;
  isActive?: boolean | null;
  replacedBy?: string | null;
  deletedAt?: string | null;
}

/** What the rows read of a product's pharmacy record (`${productId}:ph`). */
export interface ReorderPharmacy {
  productId: string;
  catalogId?: string | null;
  companyId?: string | null;
  /** The company's name as the shop typed it (a custom medicine, or overridden). */
  company?: string | null;
  generic?: string | null;
  strength?: string | null;
  form?: string | null;
  formId?: string | null;
  deletedAt?: string | null;
}

/** One product's stock facts for the reorder list. */
export interface ReorderRow {
  productId: string;
  name: string;
  /** Milli base units that may be sold today. */
  sellable: number;
  lowStockThreshold: number;
  /** Base units in the product's biggest pack (its box); 1 without packs. */
  boxBase: number;
  /** Inactive, replaced or deleted: never ordered, covers nothing. */
  hidden: boolean;
  catalogId: string | null;
  /** The shop's own facts (a custom medicine, or overridden); the catalog fills in the rest. */
  companyId: string | null;
  /** The company's name as the shop typed it ("": the catalog's). */
  company: string;
  generic: string;
  strength: string;
  form: string;
}

/** Base units in a product's biggest pack level (packs go small to big); 1 without any. */
export const boxBaseOf = (p: Pick<ReorderProduct, "packs">) => {
  const packs = p.packs ?? [];
  const last = packs[packs.length - 1];
  return last && last.base > 1 ? last.base : 1;
};

/**
 * The rows of every product a pharmacy would reorder or that covers another: the medicines (a
 * pharmacy record) and anything else with a low-stock threshold. Sorted by product id, so the
 * device and the server give the same list.
 */
export function reorderRows(
  products: readonly ReorderProduct[],
  batches: readonly BatchRow[],
  pharmacy: readonly ReorderPharmacy[],
  today: string,
): ReorderRow[] {
  const records = new Map<string, ReorderPharmacy>();
  for (const r of pharmacy) if (!r.deletedAt) records.set(r.productId, r);
  const batchesOf = new Map<string, BatchRow[]>();
  for (const b of batches) {
    if (b.status === "merged") continue;
    const list = batchesOf.get(b.productId) ?? [];
    list.push(b);
    batchesOf.set(b.productId, list);
  }
  const out: ReorderRow[] = [];
  for (const p of products) {
    const ph = records.get(p.id);
    const threshold = Math.max(0, p.lowStockThreshold ?? 0);
    if (!ph && threshold === 0) continue;
    const sellable = p.trackBatch
      ? sellableQty(p, batchesOf.get(p.id) ?? [], today)
      : Math.max(0, p.stock);
    out.push({
      productId: p.id,
      name: p.name,
      sellable,
      lowStockThreshold: threshold,
      boxBase: boxBaseOf(p),
      hidden: !!p.deletedAt || p.isActive === false || !!p.replacedBy,
      catalogId: ph?.catalogId ?? null,
      companyId: ph?.companyId?.trim() || null,
      company: ph?.company?.trim() ?? "",
      generic: ph?.generic?.trim() ?? "",
      strength: ph?.strength?.trim() ?? "",
      form: ph?.formId?.trim() || ph?.form?.trim() || "",
    });
  }
  return out.sort((a, b) =>
    a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0,
  );
}

/** What the reorder list needs of the catalog (read on the device). */
export interface ReorderCatalog {
  item: (catalogId: string) =>
    | {
        genericText?: string | null;
        strength?: string | null;
        formId?: string | null;
        companyId?: string | null;
      }
    | undefined;
  /** A company's name ("" when not known). */
  companyName: (companyId: string) => string;
}

/** No catalog on the device: the shop's own facts only. */
export const NO_REORDER_CATALOG: ReorderCatalog = {
  item: () => undefined,
  companyName: () => "",
};

/**
 * The candidates of src/lib/reorder.ts: the shop's facts first, the catalog's after (as the
 * counter's alternatives read them: the catalog form id for a catalog medicine).
 */
export function reorderCandidates(
  rows: readonly ReorderRow[],
  catalog: ReorderCatalog = NO_REORDER_CATALOG,
): ReorderCandidate[] {
  return rows.map((r) => {
    const item = r.catalogId ? catalog.item(r.catalogId) : undefined;
    const companyId = r.companyId || item?.companyId || null;
    return {
      productId: r.productId,
      name: r.name,
      sellable: r.sellable,
      lowStockThreshold: r.lowStockThreshold,
      boxBase: r.boxBase,
      hidden: r.hidden,
      generic: r.generic || item?.genericText || "",
      strength: r.strength || item?.strength || "",
      form: item?.formId || r.form || "",
      companyId,
      companyName:
        r.company || (companyId ? catalog.companyName(companyId) : ""),
    };
  });
}

/** The reorder list from the rows (see {@link reorderRows}) and the device's catalog. */
export function reorderFrom(
  rows: readonly ReorderRow[],
  catalog: ReorderCatalog = NO_REORDER_CATALOG,
): ReorderLine[] {
  return reorderList(reorderCandidates(rows, catalog));
}

/** What today's order reads of a short-list row. */
export interface ShortListOrderRow {
  id: string;
  status: OrderShortListRow["status"];
  name: string;
  qtyText?: string | null;
  qtyBase?: number | null;
  productId?: string | null;
  catalogId?: string | null;
  companyId?: string | null;
  customerId?: string | null;
  customerPhone?: string | null;
  advance?: number | null;
  advanceSaleId?: string | null;
  deletedAt?: string | null;
}

/**
 * Short-list rows as today's order reads them: each with its company (the row's, else its
 * product's, else its catalog item's) and its product's box, so the order can group and count in
 * boxes.
 */
export function orderShortListRows(
  rows: readonly ShortListOrderRow[],
  products: readonly ReorderRow[],
  catalog: ReorderCatalog = NO_REORDER_CATALOG,
): OrderShortListRow[] {
  const byId = new Map(products.map((p) => [p.productId, p]));
  return rows
    .filter((r) => !r.deletedAt)
    .map((r) => {
      const product = r.productId ? byId.get(r.productId) : undefined;
      const catalogId = r.catalogId || product?.catalogId || null;
      const item = catalogId ? catalog.item(catalogId) : undefined;
      const companyId =
        r.companyId || product?.companyId || item?.companyId || null;
      // The product's own company text when the row is that product's.
      const ownName =
        product && (!r.companyId || r.companyId === product.companyId)
          ? product.company
          : "";
      return {
        id: r.id,
        status: r.status,
        name: r.name,
        qtyText: r.qtyText ?? "",
        qtyBase: r.qtyBase ?? null,
        productId: r.productId ?? null,
        catalogId,
        customerId: r.customerId ?? null,
        customerPhone: r.customerPhone ?? "",
        advance: r.advance ?? 0,
        advanceSaleId: r.advanceSaleId ?? null,
        companyId,
        companyName:
          ownName || (companyId ? catalog.companyName(companyId) : ""),
        boxBase: product?.boxBase ?? null,
      };
    });
}
