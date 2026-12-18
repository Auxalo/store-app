import { getLocalDb, type StoreDB } from "@/db/local/db";
import type { ShortListItem, Supplier } from "@/db/local/types";
import { type CatalogDB, getCatalogDb } from "@/features/pharmacy/catalog/db";
import { catalogFactsFor } from "@/features/pharmacy/catalog/facts";
import {
  buildTodaysOrder,
  type OrderGroup,
  type ReorderLine,
} from "@/lib/reorder";
import {
  catalogIdsMatching,
  catalogOnlyIds,
  hasUnusedAdvance,
  type ShortListRowFacts,
  shortListAdvanceFor,
  shortListRowsClosedBy,
} from "@/lib/short-list";
import {
  NO_REORDER_CATALOG,
  orderShortListRows,
  type ReorderCatalog,
  type ReorderRow,
  reorderFrom,
} from "@/reports/reorder";
import { loadReorderRows } from "@/reports/reorder-local";
import { localList } from "./local";
import { fetchPage } from "./online";
import { type ListParamsInput, parseListParams } from "./spec";

/**
 * Ordering (pharmacy, plan §7.6, Phase 3), whichever way this device gets its data: the short list
 * ("ঘাটতি খাতা"), the reorder list and "আজকের অর্ডার" (today's order). The rules are pure
 * (src/lib/short-list.ts, src/lib/reorder.ts, src/reports/reorder.ts); this gathers their records
 * from the device (offline mode) or the server (online mode: today's order is worked out there,
 * src/server/pharmacy-orders.ts, with the same rules).
 */

type Mode = "online" | "offline";

const PAGE = 200;
/** A shop has at most a few thousand rows; this bounds a runaway loop, not a real shop. */
const MAX_PAGES = 100;

/** Every record of a list (all pages), from the device or the server. */
async function loadAll<T>(
  mode: Mode,
  resource: "shortList" | "suppliers",
  input: ListParamsInput<"shortList"> | ListParamsInput<"suppliers">,
  db: StoreDB,
  signal?: AbortSignal,
): Promise<T[]> {
  const params = parseListParams(resource, input);
  if (mode === "offline") {
    const page = await localList(
      db,
      resource,
      params,
      Number.MAX_SAFE_INTEGER,
      "UTC",
    );
    return page.items as unknown as T[];
  }
  const out: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await fetchPage(resource, params, cursor, PAGE, signal);
    out.push(...(result.items as unknown as T[]));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  return out;
}

/** The short list's rows for a question (default: still wanted, newest first). */
export function loadShortList(
  mode: Mode,
  input: ListParamsInput<"shortList"> = {},
  db: StoreDB = getLocalDb(),
  signal?: AbortSignal,
): Promise<ShortListItem[]> {
  return loadAll<ShortListItem>(mode, "shortList", input, db, signal);
}

/**
 * The rows a received purchase closes (still wanted, for a product it brought in): the ids for
 * `shortList.close {ids, purchaseId}`, sent right after the purchase. Empty: nothing to send.
 */
export async function shortListIdsClosedBy(
  mode: Mode,
  productIds: Iterable<string>,
  db: StoreDB = getLocalDb(),
): Promise<string[]> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return [];
  const rows = await loadShortList(mode, { status: "wanted" }, db);
  const catalogIds = await catalogIdsOfRows(mode, rows, ids, db);
  return shortListRowsClosedBy(rows, ids, catalogIds).map((r) => r.id);
}

/**
 * The shop's products for these catalog items (their medicine records, `${productId}:ph`):
 * catalog id → product ids. Deleted records do not count.
 */
async function shopProductsOfCatalog(
  mode: Mode,
  catalogIds: readonly string[],
  db: StoreDB,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const add = (doc: {
    catalogId?: unknown;
    productId?: unknown;
    deletedAt?: unknown;
  }) => {
    if (doc.deletedAt || typeof doc.catalogId !== "string") return;
    if (typeof doc.productId !== "string") return;
    out.set(doc.catalogId, [...(out.get(doc.catalogId) ?? []), doc.productId]);
  };
  if (mode === "offline") {
    const records = await db.pharmacyProducts
      .where("catalogId")
      .anyOf([...catalogIds])
      .toArray();
    records.forEach(add);
    return out;
  }
  // Online: one small page per catalog item (only rows asked for before the shop stocked them).
  for (const catalogId of catalogIds) {
    const page = await fetchPage(
      "pharmacyProducts",
      parseListParams("pharmacyProducts", { catalogId }),
      null,
      PAGE,
    );
    page.items.forEach(add);
  }
  return out;
}

/**
 * The catalog items of `rows` (catalog-only rows: asked for before the shop stocked the medicine)
 * that one of `productIds` is now, so a sale or a purchase of that product settles them. Reads the
 * medicine records only when there is such a row.
 */
async function catalogIdsOfRows(
  mode: Mode,
  rows: readonly ShortListRowFacts[],
  productIds: readonly string[],
  db: StoreDB,
): Promise<string[]> {
  const wanted = catalogOnlyIds(rows);
  if (wanted.length === 0 || productIds.length === 0) return [];
  const productsOf = await shopProductsOfCatalog(mode, wanted, db);
  return catalogIdsMatching(rows, productIds, productsOf);
}

/**
 * The advance to use on a sale to `customerId` (see shortListAdvanceFor): their rows with an
 * unused advance for a product (or catalog item) in the cart. The counter puts `creditUsed` on the
 * sale and then marks each row's advance used (`shortList.update {advanceSaleId}`).
 */
export async function shortListAdvanceForSale(
  mode: Mode,
  input: {
    customerId: string | null | undefined;
    productIds: Iterable<string>;
    catalogIds?: Iterable<string>;
    total: number;
    availableCredit: number;
  },
  db: StoreDB = getLocalDb(),
): Promise<{ creditUsed: number; rows: ShortListItem[] }> {
  if (!input.customerId) return { creditUsed: 0, rows: [] };
  const rows = await loadShortList(
    mode,
    { status: "all", customerId: input.customerId, advanceOnly: true },
    db,
  );
  // A row asked for by catalog item only is theirs too once the shop sells that medicine.
  const productIds = [...new Set(input.productIds)];
  const catalogIds = [
    ...(input.catalogIds ?? []),
    ...(await catalogIdsOfRows(
      mode,
      rows.filter(hasUnusedAdvance),
      productIds,
      db,
    )),
  ];
  return shortListAdvanceFor({ ...input, productIds, catalogIds, rows });
}

/** Every supplier (for today's order: who brings which company). */
export function loadSuppliers(
  mode: Mode,
  db: StoreDB = getLocalDb(),
): Promise<Supplier[]> {
  return loadAll<Supplier>(mode, "suppliers", {}, db);
}

/**
 * What the reorder list and today's order need of the device's catalog: these items' generic,
 * strength, form and company, and the companies' names (the items' and `companyIds`). Without a
 * catalog on the device: nothing (the shop's own facts still count).
 */
export async function deviceReorderCatalog(
  catalogIds: Iterable<string | null | undefined>,
  companyIds: Iterable<string | null | undefined> = [],
  catalogDb: CatalogDB = getCatalogDb(),
): Promise<ReorderCatalog> {
  const facts = await catalogFactsFor(catalogDb, catalogIds);
  const wanted = [
    ...new Set(
      [
        ...[...facts.items.values()].map((i) => i.companyId),
        ...companyIds,
      ].filter((id): id is string => !!id),
    ),
  ];
  let names = new Map<string, string>();
  if (wanted.length > 0)
    try {
      const rows = await catalogDb.companies.bulkGet(wanted);
      names = new Map(rows.filter((r) => !!r).map((r) => [r.id, r.name]));
    } catch {
      // No catalog on this device (blocked storage, an old browser): no names.
    }
  if (facts.items.size === 0 && names.size === 0) return NO_REORDER_CATALOG;
  return {
    item: (id) => facts.items.get(id),
    companyName: (id) => names.get(id) ?? "",
  };
}

export interface TodaysOrder {
  /** The reorder list (low stock, by generic), by company. */
  reorder: ReorderLine[];
  /** Short list + reorder, one line per product, grouped by company with its suppliers. */
  groups: OrderGroup[];
}

/** Today's order from its records (pure; {@link loadTodaysOrder} gathers them on the device). */
export function todaysOrderFrom(input: {
  rows: readonly ReorderRow[];
  shortList: readonly ShortListItem[];
  suppliers: readonly Supplier[];
  catalog?: ReorderCatalog;
}): TodaysOrder {
  const catalog = input.catalog ?? NO_REORDER_CATALOG;
  const reorder = reorderFrom(input.rows, catalog);
  const groups = buildTodaysOrder({
    reorder,
    shortList: orderShortListRows(input.shortList, input.rows, catalog),
    suppliers: input.suppliers
      .filter((s) => !s.deletedAt && (s.companyIds?.length ?? 0) > 0)
      .map((s) => ({ id: s.id, name: s.name, companyIds: s.companyIds })),
  });
  return { reorder, groups };
}

/** Today's order on this device (offline mode), the catalog from the device too. */
export async function localTodaysOrder(
  dbs: { db?: StoreDB; catalogDb?: CatalogDB } = {},
): Promise<TodaysOrder> {
  const db = dbs.db ?? getLocalDb();
  const [rows, shortList, suppliers] = await Promise.all([
    loadReorderRows(db),
    loadShortList("offline", { status: "open" }, db),
    loadSuppliers("offline", db),
  ]);
  const catalog = await deviceReorderCatalog(
    [...rows.map((r) => r.catalogId), ...shortList.map((r) => r.catalogId)],
    [...rows.map((r) => r.companyId), ...shortList.map((r) => r.companyId)],
    dbs.catalogDb,
  );
  return todaysOrderFrom({ rows, shortList, suppliers, catalog });
}

/** Today's order from the server (online mode: `/api/pharmacy/orders`, the same rules). */
export async function onlineTodaysOrder(
  signal?: AbortSignal,
): Promise<TodaysOrder> {
  const response = await fetch("/api/pharmacy/orders", { signal });
  if (!response.ok) throw new Error(String(response.status));
  const body = (await response.json()) as TodaysOrder;
  return { reorder: body.reorder, groups: body.groups };
}

/** Today's order ("আজকের অর্ডার"), in this device's mode. */
export function loadTodaysOrder(
  mode: Mode,
  dbs: { db?: StoreDB; catalogDb?: CatalogDB } = {},
  signal?: AbortSignal,
): Promise<TodaysOrder> {
  return mode === "online" ? onlineTodaysOrder(signal) : localTodaysOrder(dbs);
}
