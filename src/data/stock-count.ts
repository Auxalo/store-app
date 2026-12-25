import { ConflictError } from "@/commands/errors";
import type { StoreDB } from "@/db/local/db";
import { getMeta } from "@/db/local/meta";
import type {
  Batch,
  PharmacyProduct,
  Product,
  StockMovement,
} from "@/db/local/types";
import { fefoCompare, poolQty } from "@/lib/batches";
import type { PackLevel } from "@/lib/packs";
import { normalizeSearch } from "@/lib/search";
import {
  COUNT_REASON,
  RECOUNT_WINDOW_MS,
  recountedKeys,
} from "@/lib/stock-count";
import { dayKey } from "@/reports/compute";
import { DataError } from "./errors";
import { fetchHead, fetchPage, fetchRecord } from "./online";
import { type ListParamsInput, parseListParams, type Resource } from "./spec";

/**
 * The sheet of a full batch-wise stock count (plan §9.5, Phase 4): the products of a shelf, of a
 * company, or all of them, each with its batches and what the records say is in them, and the shop's
 * change counter those figures are as of (`asOfSyncSeq`, which `stock.count` writes its differences
 * from). From the device (offline mode) or the server (online mode).
 */

export type CountFilter =
  | { kind: "all" }
  /** Kept on this shelf / rack (its pharmacy record). */
  | { kind: "shelf"; shelf: string }
  /** Made by this company: its catalog id, or the name the shop typed for one without. */
  | { kind: "company"; companyId?: string; company?: string };

/** What a sheet is read for: a whole count, or these products again while one is under way. */
export type CountScope = CountFilter | { kind: "products"; ids: string[] };

/**
 * What a count under way still needs on a sheet read again, whatever became of it (moved to another
 * shelf, sold out, switched off): these products, and these lines even at 0.
 */
export interface CountKeep {
  products: ReadonlySet<string>;
  lines: ReadonlySet<string>;
}

export interface CountSheetLine {
  /** The batch id, or `pool:${productId}` for stock in no batch. */
  key: string;
  batchId: string | null;
  batchNo: string;
  expiry: string | null;
  status: Batch["status"] | null;
  /** What the records say (milli base units; may be below zero). */
  expected: number;
  /** What `expected` is as of, when it was read later than the sheet. Absent: the sheet's. */
  asOfSyncSeq?: number;
  /**
   * Counted already in the last 24 hours, with a difference: to be looked at again before counting
   * twice. (One that was right wrote nothing here: the server's `recentlyCounted` has those too.)
   */
  recounted: boolean;
}

export interface CountSheetProduct {
  productId: string;
  name: string;
  nameBn: string;
  unit: Product["unit"];
  packs: PackLevel[];
  trackBatch: boolean;
  shelf: string;
  lines: CountSheetLine[];
}

export interface CountSheet {
  asOfSyncSeq: number;
  products: CountSheetProduct[];
}

/** What only the server knows about counting now (`/api/pharmacy/count`, src/server/count-devices.ts). */
export interface CountServerInfo {
  /** The other devices that may still hold sales they have not sent (lastPushAt null: never did). */
  devices: Array<{
    deviceId: string;
    name: string;
    code: string;
    lastPushAt: string | null;
  }>;
  /** Counted within 24 hours, those that were right too (they write no movement). */
  recentlyCounted: Array<{
    productId: string;
    batchId: string | null;
    at: string;
    by: string;
  }>;
  /** The latest counts, with what to look at again (src/server/commands/stock-count.ts). */
  counts: Array<{
    id: string;
    at: string;
    by: string;
    scope: string;
    note: string;
    lines: number;
    changed: number;
    flags: string[];
  }>;
}

type CountMovement = Pick<
  StockMovement,
  "productId" | "batchId" | "createdAt" | "refId" | "refType"
>;

const wanted = (
  filter: CountScope,
  productId: string,
  ph: PharmacyProduct | undefined,
) => {
  switch (filter.kind) {
    case "all":
      return true;
    case "products":
      return filter.ids.includes(productId);
    case "shelf":
      return normalizeSearch(ph?.shelf ?? "") === normalizeSearch(filter.shelf);
    case "company":
      return filter.companyId
        ? ph?.companyId === filter.companyId
        : !ph?.companyId &&
            normalizeSearch(ph?.company ?? "") ===
              normalizeSearch(filter.company ?? "");
  }
};

/** The sheet from its records (pure): products by name, batches first expiry first, the pool last. */
export function countSheetFrom(input: {
  filter: CountScope;
  keep?: CountKeep;
  asOfSyncSeq: number;
  products: readonly Product[];
  batches: readonly Batch[];
  pharmacy: readonly PharmacyProduct[];
  /** Movements of the last day (any; only counts are looked at). */
  movements: readonly CountMovement[];
  nowMs: number;
}): CountSheet {
  const records = new Map(
    input.pharmacy.filter((p) => !p.deletedAt).map((p) => [p.productId, p]),
  );
  const batchesOf = new Map<string, Batch[]>();
  for (const b of input.batches) {
    const list = batchesOf.get(b.productId) ?? [];
    list.push(b);
    batchesOf.set(b.productId, list);
  }
  const counts = input.movements.filter((m) => m.refType === COUNT_REASON);

  const products: CountSheetProduct[] = [];
  for (const p of input.products) {
    if (p.deletedAt) continue;
    const ph = records.get(p.id);
    if (
      !input.keep?.products.has(p.id) &&
      (p.isActive === false || !wanted(input.filter, p.id, ph))
    )
      continue;
    const own = batchesOf.get(p.id) ?? [];
    const lines: Omit<CountSheetLine, "recounted">[] = own
      .filter(
        (b) =>
          b.status !== "merged" && (b.qty !== 0 || input.keep?.lines.has(b.id)),
      )
      .sort(fefoCompare)
      .map((b) => ({
        key: b.id,
        batchId: b.id,
        batchNo: b.batchNo,
        expiry: b.expiry,
        status: b.status,
        expected: b.qty,
      }));
    const pool = p.trackBatch ? poolQty(p, own) : p.stock;
    if (!p.trackBatch || pool !== 0 || input.keep?.lines.has(`pool:${p.id}`))
      lines.push({
        key: `pool:${p.id}`,
        batchId: null,
        batchNo: "",
        expiry: null,
        status: null,
        expected: pool,
      });
    const again = new Set(
      recountedKeys(
        lines.map((l) => ({ productId: p.id, batchId: l.batchId })),
        counts,
        input.nowMs,
      ),
    );
    products.push({
      productId: p.id,
      name: p.name,
      nameBn: p.nameBn ?? "",
      unit: p.unit,
      packs: p.packs ?? [],
      trackBatch: !!p.trackBatch,
      shelf: ph?.shelf ?? "",
      lines: lines.map((l) => ({ ...l, recounted: again.has(l.key) })),
    });
  }
  products.sort(
    (a, b) =>
      a.name.localeCompare(b.name, "en") ||
      (a.productId < b.productId ? -1 : 1),
  );
  return { asOfSyncSeq: input.asOfSyncSeq, products };
}

/**
 * The sheet from this device: its position and its records read at one moment. Refused
 * (CONFLICT:COUNT_OUTBOX, COUNT_STALE_PULL) while the records are ahead of the position: work not
 * sent yet, or sent but not downloaded (a save only sends, src/sync/manager.ts). The figures then
 * hold a sale the position does not, and a count would take it out of stock a second time. A full
 * sync brings the two together (src/data/count-fresh.ts).
 */
export function localCountSheet(
  db: StoreDB,
  filter: CountScope,
  { keep, nowMs = Date.now() }: { keep?: CountKeep; nowMs?: number } = {},
): Promise<CountSheet> {
  return db.transaction(
    "r",
    [
      db.syncMeta,
      db.products,
      db.batches,
      db.pharmacyProducts,
      db.stockMovements,
      db.outbox,
    ],
    async () => {
      const from = new Date(nowMs - RECOUNT_WINDOW_MS).toISOString();
      const ids = filter.kind === "products" ? filter.ids : null;
      const [waiting, position, products, batches, pharmacy, movements] =
        await Promise.all([
          db.outbox
            .where("status")
            .anyOf("pending", "syncing", "conflict")
            .count(),
          getMeta(db, "cursor"),
          ids
            ? db.products.where("id").anyOf(ids).toArray()
            : db.products.toArray(),
          ids
            ? db.batches.where("productId").anyOf(ids).toArray()
            : db.batches.toArray(),
          ids
            ? db.pharmacyProducts.where("productId").anyOf(ids).toArray()
            : db.pharmacyProducts.toArray(),
          ids
            ? db.stockMovements
                .where("productId")
                .anyOf(ids)
                .filter((m) => m.createdAt >= from)
                .toArray()
            : db.stockMovements.where("createdAt").aboveOrEqual(from).toArray(),
        ]);
      if (waiting > 0) throw new ConflictError("COUNT_OUTBOX");
      const cursor = position ?? 0;
      // (Every movement moves its product or a batch, so those two say it for older movements too.)
      const ahead = (r: { syncSeq?: number }) => (r.syncSeq ?? 0) > cursor;
      if (
        products.some(ahead) ||
        batches.some(ahead) ||
        movements.some((m) => m.syncSeq === undefined || ahead(m))
      )
        throw new ConflictError("COUNT_STALE_PULL");
      return countSheetFrom({
        filter,
        keep,
        asOfSyncSeq: cursor,
        products,
        batches,
        pharmacy,
        movements,
        nowMs,
      });
    },
  );
}

const PAGE = 200;
const MAX_PAGES = 200;
/** How often the lists are read again when somebody saved something meanwhile. */
const MAX_READS = 3;

async function everyRecord<T, R extends Resource>(
  resource: R,
  input: ListParamsInput<R>,
  signal?: AbortSignal,
): Promise<T[]> {
  const params = parseListParams(resource, input);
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

interface SheetRecords {
  products: Product[];
  batches: Batch[];
  pharmacy: PharmacyProduct[];
  movements: StockMovement[];
}

async function shopRecords(
  nowMs: number,
  signal?: AbortSignal,
): Promise<SheetRecords> {
  // (A day earlier than the window in any time zone; the window itself is applied to the rows.)
  const from = dayKey(
    new Date(nowMs - 2 * RECOUNT_WINDOW_MS).toISOString(),
    "UTC",
  );
  const [products, batches, pharmacy, movements] = await Promise.all([
    everyRecord<Product, "products">("products", {}, signal),
    everyRecord<Batch, "batches">("batches", {}, signal),
    everyRecord<PharmacyProduct, "pharmacyProducts">(
      "pharmacyProducts",
      {},
      signal,
    ),
    everyRecord<StockMovement, "stockMovements">(
      "stockMovements",
      { type: "correction", from },
      signal,
    ),
  ]);
  return { products, batches, pharmacy, movements };
}

/** Only these products, two small requests each (a shelf is counted a medicine at a time). */
async function productRecords(
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<SheetRecords> {
  const out: SheetRecords = {
    products: [],
    batches: [],
    pharmacy: [],
    movements: [],
  };
  await Promise.all(
    ids.map(async (id) => {
      const [found, batches] = await Promise.all([
        fetchRecord("products", id, signal).catch((error) => {
          // Deleted while the shelf was being counted.
          if (error instanceof DataError && error.status === 404) return null;
          throw error;
        }),
        everyRecord<Batch, "batches">("batches", { productId: id }, signal),
      ]);
      if (!found) return;
      out.products.push(found.record as unknown as Product);
      out.batches.push(...batches);
      out.pharmacy.push(
        ...((found.extra.pharmacyProducts ??
          []) as unknown as PharmacyProduct[]),
      );
      out.movements.push(
        ...((found.extra.stockMovements ?? []) as unknown as StockMovement[]),
      );
    }),
  );
  return out;
}

/**
 * The sheet from the server. The shop's change counter is asked for before and after the lists: when
 * it moved, they are read again. (Should it keep moving, the sheet may hold a figure that is not the
 * shop's as of `asOfSyncSeq`: the server then refuses the count with COUNT_STALE_PULL, it never
 * counts it wrong.)
 */
export async function onlineCountSheet(
  filter: CountScope,
  { keep, signal }: { keep?: CountKeep; signal?: AbortSignal } = {},
): Promise<CountSheet> {
  let head = await fetchHead();
  for (let read = 1; ; read++) {
    const nowMs = Date.now();
    const { products, batches, pharmacy, movements } = await (filter.kind ===
    "products"
      ? productRecords(filter.ids, signal)
      : shopRecords(nowMs, signal));
    const after = await fetchHead();
    const settled = after === head;
    head = after;
    if (settled || read >= MAX_READS)
      return countSheetFrom({
        filter,
        keep,
        asOfSyncSeq: head,
        products,
        batches,
        pharmacy,
        movements,
        nowMs,
      });
  }
}
