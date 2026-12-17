import { sha256 } from "@noble/hashes/sha2.js";
import { isExpired } from "./expiry";
import { base32 } from "./ids";
import { divRound } from "./money";
import { bnToEn } from "./numerals";
import {
  levelPrice,
  levelsOf,
  listPriceFor,
  mrpOf,
  type PackLevel,
  type PriceRef,
  stockQty,
} from "./packs";
import type { UnitCode } from "./units";

/**
 * Batches (lots) of a product: each has its own batch no., expiry, printed MRP and cost. Stock of a
 * product = its batches + the "pool" (stock not in any batch: what it had before batches were
 * tracked, or sold before it was entered). Pure, so the device, the server, `prepare` and the
 * overlays all allocate and price a sale the same way. Quantities are milli BASE units, money poisha.
 *
 * A product without `trackBatch` (every grocery item) never has batches: none of this runs for it.
 */

export const BATCH_STATUSES = [
  "active",
  "quarantined",
  "recalled",
  "merged",
] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

/** `receivedAt` of the "পুরনো স্টক" (old stock) batch a pool is turned into: it sells first. */
export const OLD_STOCK_RECEIVED = "1970-01-01";
/** At most this many batches on one sale line; the device splits a line that needs more. */
export const MAX_LINE_ALLOCATIONS = 20;

/** What allocation and pricing read of a batch (the local record and the server doc both fit). */
export interface BatchRow {
  id: string;
  productId: string;
  batchNo: string;
  expiry: string;
  mrp?: number | null;
  mrpPer?: number | null;
  boxBase?: number | null;
  /** Milli base units on hand (may be negative after two offline devices sold the last strip). */
  qty: number;
  costTotal: number;
  costQty: number;
  receivedAt: string;
  status: BatchStatus;
  mergedInto?: string | null;
}

/** What allocation and pricing read of a product. */
export interface BatchProduct {
  id: string;
  /** Milli base units: batches + pool. */
  stock: number;
  unit: UnitCode;
  packs?: readonly PackLevel[] | null;
  sellingPrice: number;
  mrp?: number | null;
  mrpPer?: number | null;
  trackBatch?: boolean | null;
  stockStatus?: "uncounted" | "tracked" | null;
}

// ---------------------------------------------------------------------------------------------
// Identity

/**
 * A batch no. as a key: Unicode-normalised, Bangla digits as ASCII, upper-case, without spaces,
 * dashes, dots or slashes. "bx-2307a" and "BX 2307A" are the same batch.
 */
export function batchKey(batchNo: string): string {
  return bnToEn((batchNo ?? "").normalize("NFKC"))
    .toUpperCase()
    .replace(/[\s\-./]/g, "");
}

/**
 * What identifies a batch within its product: its key, or for an invoice without a batch no. the
 * expiry month ("NB:2027-07"), so two such invoices with the same expiry month are one batch.
 */
export function batchIdentity(b: { batchNo: string; expiry: string }): string {
  return batchKey(b.batchNo) || `NB:${b.expiry.slice(0, 7)}`;
}

/** The identity of the old-stock batch a pool becomes, made by the operation `sourceOpId`. */
export const oldStockKey = (sourceOpId: string) => `OLD:${sourceOpId}`;
/** The identity of a batch's quarantine twin (a part of it set aside). */
export const quarantineKey = (batchId: string) => `${batchId}:q`;

const encoder = new TextEncoder();

/**
 * A batch's id: the same on every device and on the server for the same shop, product and identity,
 * so two offline devices entering the same batch end up with one. The server recomputes it.
 */
export function batchIdFor(
  storeId: string,
  productId: string,
  key: string,
): string {
  const digest = sha256(encoder.encode(`${storeId}|${productId}|${key}`));
  return `b_${base32(digest).slice(0, 20)}`;
}

/** The id of a batch's quarantine twin. */
export const quarantineBatchId = (
  storeId: string,
  productId: string,
  batchId: string,
) => batchIdFor(storeId, productId, quarantineKey(batchId));

/** Follows `mergedInto` from a batch to the batch that holds its stock now. */
export function resolveBatchId(
  id: string,
  batchesById: ReadonlyMap<string, { mergedInto?: string | null }>,
): string {
  const seen = new Set<string>([id]);
  let current = id;
  for (;;) {
    const next = batchesById.get(current)?.mergedInto;
    if (!next || seen.has(next)) return current;
    seen.add(next);
    current = next;
  }
}

// ---------------------------------------------------------------------------------------------
// Order, stock and cost

/**
 * First expiry, first out: the old-stock batch first, then by expiry (no expiry last), then by
 * when it came in, then by id (so every device orders the same way). The positive pool, which is
 * older still, is taken before any batch.
 */
export function fefoCompare(
  a: Pick<BatchRow, "id" | "expiry" | "receivedAt">,
  b: Pick<BatchRow, "id" | "expiry" | "receivedAt">,
): number {
  const aOld = a.receivedAt === OLD_STOCK_RECEIVED;
  const bOld = b.receivedAt === OLD_STOCK_RECEIVED;
  if (aOld !== bOld) return aOld ? -1 : 1;
  if (a.expiry !== b.expiry) return a.expiry < b.expiry ? -1 : 1;
  if (a.receivedAt !== b.receivedAt)
    return a.receivedAt < b.receivedAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** A batch that can be sold today: active, not expired, with stock. */
export const isSellable = (
  b: Pick<BatchRow, "status" | "expiry" | "qty">,
  today: string,
) => b.status === "active" && !isExpired(b.expiry, today) && b.qty > 0;

/**
 * Whether moving stock from `from` to `to` (null: the pool, which has no expiry) gives it a later
 * expiry or makes expired stock sellable again: a correction only the owner makes (settings.manage).
 * Setting expired stock aside (into another expired batch or its quarantine twin) is not. One rule
 * for the device handler and the server, whatever the source's status.
 */
export function extendsExpiry(
  from: { expiry: string } | null | undefined,
  to: { expiry: string } | null | undefined,
  today: string,
): boolean {
  if (!from) return false;
  const expired = isExpired(from.expiry, today);
  if (!to) return expired;
  return to.expiry > from.expiry || (expired && !isExpired(to.expiry, today));
}

/**
 * a.mrp/a.mrpPer compared with b.mrp/b.mrpPer (MRPs printed for different pack sizes), exactly
 * (cross-multiplied, no float division): −1, 0 or 1. Device and server use it to tell an MRP rise.
 */
export function comparePerBase(
  a: { mrp: number; mrpPer: number },
  b: { mrp: number; mrpPer: number },
): number {
  const left = a.mrp * b.mrpPer;
  const right = b.mrp * a.mrpPer;
  return left === right ? 0 : left < right ? -1 : 1;
}

/** The batches that can be sold today, in FEFO order. */
export function sellableBatches<B extends BatchRow>(
  batches: readonly B[],
  today: string,
): B[] {
  return batches.filter((b) => isSellable(b, today)).sort(fefoCompare);
}

/** Stock not in any batch: the product's stock less what its batches hold (may be negative). */
export function poolQty(
  product: Pick<BatchProduct, "id" | "stock">,
  batches: readonly Pick<BatchRow, "productId" | "qty">[],
): number {
  let inBatches = 0;
  for (const b of batches) if (b.productId === product.id) inBatches += b.qty;
  return product.stock - inBatches;
}

/** What can be sold today: sellable batches plus a positive pool. */
export function sellableQty(
  product: Pick<BatchProduct, "id" | "stock">,
  batches: readonly BatchRow[],
  today: string,
): number {
  let qty = Math.max(0, poolQty(product, batches));
  for (const b of batches)
    if (b.productId === product.id && isSellable(b, today)) qty += b.qty;
  return qty;
}

/** Stock that is there but may not be sold: expired, quarantined or recalled batches. */
export function unsellableQty(
  product: Pick<BatchProduct, "id">,
  batches: readonly BatchRow[],
  today: string,
): number {
  let qty = 0;
  for (const b of batches) {
    if (b.productId !== product.id || b.qty <= 0 || b.status === "merged")
      continue;
    if (b.status !== "active" || isExpired(b.expiry, today)) qty += b.qty;
  }
  return qty;
}

/** The nearest expiry among the batches that can be sold today, or null. */
export function nearestExpiry(
  batches: readonly BatchRow[],
  today: string,
): string | null {
  let nearest: string | null = null;
  for (const b of batches)
    if (isSellable(b, today) && (nearest === null || b.expiry < nearest))
      nearest = b.expiry;
  return nearest;
}

/**
 * Average cost of a batch, poisha per base unit (a float: use it only to work out a rounded cost
 * right away). A batch with no costed stock uses `fallbackPerBase` (the product's purchase price).
 */
export function avgCost(
  batch: Pick<BatchRow, "costTotal" | "costQty">,
  fallbackPerBase: number,
): number {
  return batch.costQty > 0
    ? batch.costTotal / (batch.costQty / 1000)
    : fallbackPerBase;
}

/** The cost of `milliQty` base units at an average cost, rounded to the poisha. */
export const allocCost = (avg: number, milliQty: number) =>
  Math.round((avg * milliQty) / 1000);

/**
 * The cost `milliQty` base units take out of (or move from) a batch: at its average, or all of its
 * cost when they are all of its costed stock, so moving a whole batch leaves no stray poisha.
 */
export function batchCostFor(
  batch: Pick<BatchRow, "costTotal" | "costQty">,
  fallbackPerBase: number,
  milliQty: number,
): number {
  if (batch.costQty > 0 && milliQty === batch.costQty) return batch.costTotal;
  return allocCost(avgCost(batch, fallbackPerBase), milliQty);
}

/**
 * The cost (poisha) `milliQty` base units bring into a batch at the product's purchase price: stock
 * with no cost of its own (an adjustment in, an opening line without a cost, stock out of the pool).
 * Undefined while no purchase price is known: the batch then takes the stock without a cost, and
 * its average does not move. Plan §6.1; one rule for the device, the server and the overlays.
 */
export function costAtPrice(
  purchasePrice: number,
  milliQty: number,
): number | undefined {
  return purchasePrice > 0
    ? divRound(purchasePrice * milliQty, 1000)
    : undefined;
}

/**
 * The cost (poisha, positive for a positive qty) `milliQty` base units take out of a batch: at its
 * average (all of its cost when all of its costed stock goes; batchCostFor). Undefined for a batch
 * that holds no costed stock: it moves no cost, so its cost figures never go below zero.
 */
export function costFromBatch(
  batch: Pick<BatchRow, "costTotal" | "costQty">,
  fallbackPerBase: number,
  milliQty: number,
): number | undefined {
  return batch.costQty > 0
    ? batchCostFor(batch, fallbackPerBase, milliQty)
    : undefined;
}

/**
 * The cost of one of a sale line's unit from its allocations: Σ allocation costs ÷ the number of
 * line units (`qty` milli line units). `costOf` gives an allocation's cost.
 */
export function allocationsUnitCost(
  parts: readonly { batchId: string | null; qty: number }[],
  qty: number,
  costOf: (batchId: string | null, milliQty: number) => number,
): number {
  if (qty <= 0) return 0;
  const total = parts.reduce((sum, p) => sum + costOf(p.batchId, p.qty), 0);
  return divRound(total * 1000, qty);
}

// ---------------------------------------------------------------------------------------------
// Price (N5: the lowest printed price the customer could be holding)

/** Whether `factor` is the product's box level. */
export const isBoxLevel = (
  product: { packs?: readonly PackLevel[] | null },
  factor: number,
) => !!product.packs?.some((l) => l.unit === "box" && l.base === factor);

/**
 * Whether a batch can give a line of this level (plan 1C §4b): a BOX line only from a batch bought
 * in the product's current box (its `boxBase` unset or equal to the line's factor), so the box on
 * the shelf and the box on the bill are the same size. Strip and tablet lines take any batch. A
 * batch bought in another box size is sold in strips ("এই ব্যাচে বক্স = ৫×১০ — পাতায় বিক্রি করুন").
 */
export function batchFitsLevel(
  product: { packs?: readonly PackLevel[] | null },
  batch: Pick<BatchRow, "boxBase">,
  factor: number,
): boolean {
  if (!isBoxLevel(product, factor)) return true;
  return !batch.boxBase || batch.boxBase === factor;
}

/**
 * How many base units a level is priced for in a batch: a box of a batch bought in smaller boxes
 * (its `boxBase`) is priced at its own box; never above the line's own size, so a box line is never
 * priced for more than it takes off the shelf.
 */
export function levelBase(
  product: { packs?: readonly PackLevel[] | null },
  batch: Pick<BatchRow, "boxBase">,
  factor: number,
): number {
  return isBoxLevel(product, factor) && batch.boxBase && batch.boxBase > 0
    ? Math.min(batch.boxBase, factor)
    : factor;
}

export interface LinePrice {
  /** Poisha per one of the line's unit. */
  unitPrice: number;
  /** The MRP it was priced from (null: the product has none; the retail price rules apply). */
  priceRef: PriceRef | null;
}

/** The price from the product's own (default) MRP, or its selling price when it has none. */
function productPrice(product: BatchProduct, factor: number): LinePrice {
  const anchor = mrpOf(product);
  return anchor
    ? {
        unitPrice: levelPrice(anchor.mrp, anchor.mrpPer, factor),
        priceRef: { batchId: null, mrp: anchor.mrp, mrpPer: anchor.mrpPer },
      }
    : { unitPrice: listPriceFor(product, factor), priceRef: null };
}

/** The price of a level from one batch's printed MRP (the product's when the batch has none). */
export function batchPrice(
  product: BatchProduct,
  batch: BatchRow,
  factor: number,
): LinePrice {
  const anchor = mrpOf(batch);
  if (!anchor) return productPrice(product, factor);
  return {
    unitPrice: levelPrice(
      anchor.mrp,
      anchor.mrpPer,
      levelBase(product, batch, factor),
    ),
    priceRef: { batchId: batch.id, mrp: anchor.mrp, mrpPer: anchor.mrpPer },
  };
}

/**
 * The price of one of a level: a pinned batch's own price; otherwise the LOWEST price among the
 * batches that can be sold today and a positive pool (at the product's default MRP), so the
 * customer is never charged above the lowest printed price on the shelf. With nothing in stock,
 * the product's default.
 */
export function linePrice(
  product: BatchProduct,
  batches: readonly BatchRow[],
  factor: number,
  pinnedBatchId: string | null | undefined,
  today: string,
): LinePrice {
  const own = batches.filter((b) => b.productId === product.id);
  if (pinnedBatchId) {
    const byId = new Map(own.map((b) => [b.id, b]));
    const pinned = byId.get(resolveBatchId(pinnedBatchId, byId));
    if (pinned) return batchPrice(product, pinned, factor);
  }
  let best: LinePrice | null =
    poolQty(product, own) > 0 ? productPrice(product, factor) : null;
  for (const b of sellableBatches(own, today)) {
    // A box line never comes from a batch bought in another box size (§4b): it sets no price.
    if (!batchFitsLevel(product, b, factor)) continue;
    const price = batchPrice(product, b, factor);
    if (!best || price.unitPrice < best.unitPrice) best = price;
  }
  return best ?? productPrice(product, factor);
}

// ---------------------------------------------------------------------------------------------
// Allocation (plan §6.3)

/** One part of a sale line: from a batch, or from the pool (`batchId` null). */
export interface AllocationPart {
  batchId: string | null;
  /** Milli base units. */
  qty: number;
  /** What the batch says, so a server that has not heard of it yet can make a stub. */
  batchNo?: string;
  expiry?: string;
  mrp?: number;
  mrpPer?: number;
}

export interface AllocLine {
  productId: string;
  /** Milli line units. */
  qty: number;
  factor?: number | null;
  /** The batch the cashier chose for this line. */
  pinnedBatchId?: string | null;
}

/**
 * Why a line may not be sold: only expired or set-aside stock could cover it (`onlyExpired`); the
 * pinned batch is expired (`pinnedExpired`) or not available (`pinnedUnavailable`: not active, not
 * this product's); a box line whose stock is in batches bought in another box size (`boxSize`: sell
 * it in strips), or a box line pinned to such a batch.
 */
export const LINE_BLOCKS = [
  "onlyExpired",
  "pinnedExpired",
  "pinnedUnavailable",
  "boxSize",
] as const;
export type LineBlock = (typeof LINE_BLOCKS)[number];

export interface LineAllocation {
  /** Where the line's `qty × factor` base units come from (they add up to exactly that). */
  batches: AllocationPart[];
  unitPrice: number;
  priceRef: PriceRef | null;
  /** One unit of the line comes from more than one batch ("বক্সটি দুই ব্যাচ থেকে"). */
  splitNotice?: true;
  /** The pinned batch did not hold enough; the rest came first-expiry-first. */
  pinnedShort?: true;
  /** The line may not be sold (see LineBlock). Nothing is allocated for it. */
  blocked?: LineBlock;
  /** Part of it comes from stock not entered yet: a manager must allow it ("নতুন মাল এসেছে"). */
  needsManager?: true;
}

export interface AllocateContext {
  productsById: ReadonlyMap<string, BatchProduct>;
  batchesByProduct: ReadonlyMap<string, readonly BatchRow[]>;
  /** Today in the store ("YYYY-MM-DD", see todayYmd). */
  today: string;
  /** The person may sell stock not entered yet (a manager action). */
  roleCanOverdraw: boolean;
}

/**
 * Takes a whole cart's lines out of batches, first expiry first, without booking any batch twice:
 * pinned lines first, then the others in cart order. A line in a pack level (strip, box) takes each
 * whole unit from one batch where it can, and splits a unit only when no batch holds one (at the
 * largest level that divides each part). Never takes a batch below zero. When batches run out, the
 * rest comes from the pool (stock not entered yet): blocked if expired or set-aside stock could
 * have covered it, and needing a manager unless the product is still uncounted. A box line takes
 * only batches bought in the product's current box (batchFitsLevel); when the rest of the stock is
 * in other box sizes it is blocked (`boxSize`) rather than taken from the pool.
 *
 * Returns, per line, its allocation; null for a line whose product does not track batches (or is
 * unknown): such a line is left as it is. Deterministic: same input, same output.
 */
export function allocateCart(
  lines: readonly AllocLine[],
  ctx: AllocateContext,
): Array<LineAllocation | null> {
  const remaining = new Map<string, number>();
  const poolLeft = new Map<string, number>();
  const sellable = new Map<string, BatchRow[]>();
  const tracked = (productId: string) => {
    const product = ctx.productsById.get(productId);
    return product?.trackBatch ? product : null;
  };

  for (const line of lines) {
    const product = tracked(line.productId);
    if (!product || poolLeft.has(product.id)) continue;
    const own = (ctx.batchesByProduct.get(product.id) ?? []).filter(
      (b) => b.productId === product.id,
    );
    for (const b of own) remaining.set(b.id, b.qty);
    poolLeft.set(product.id, Math.max(0, poolQty(product, own)));
    sellable.set(product.id, sellableBatches(own, ctx.today));
  }

  const results: Array<LineAllocation | null> = lines.map(() => null);
  const order = [
    ...lines.flatMap((l, i) => (l.pinnedBatchId ? [i] : [])),
    ...lines.flatMap((l, i) => (l.pinnedBatchId ? [] : [i])),
  ];

  for (const index of order) {
    const line = lines[index];
    const product = tracked(line.productId);
    if (!product) continue;
    results[index] = allocateLine(line, product, ctx, {
      remaining,
      poolLeft,
      sellable: sellable.get(product.id) ?? [],
    });
  }
  return results;
}

function allocateLine(
  line: AllocLine,
  product: BatchProduct,
  ctx: AllocateContext,
  state: {
    remaining: Map<string, number>;
    poolLeft: Map<string, number>;
    sellable: BatchRow[];
  },
): LineAllocation {
  const factor = line.factor ?? 1;
  const own = (ctx.batchesByProduct.get(product.id) ?? []).filter(
    (b) => b.productId === product.id,
  );
  const byId = new Map(own.map((b) => [b.id, b]));
  const price = linePrice(product, own, factor, line.pinnedBatchId, ctx.today);
  const result: LineAllocation = { batches: [], ...price };

  // Taken by this line so far (committed only when the line is not blocked).
  const taken = new Map<string | null, number>();
  const left = (source: string | null) =>
    (source === null
      ? (state.poolLeft.get(product.id) ?? 0)
      : (state.remaining.get(source) ?? 0)) - (taken.get(source) ?? 0);
  const take = (source: string | null, qty: number) => {
    if (qty > 0) taken.set(source, (taken.get(source) ?? 0) + qty);
  };
  let need = stockQty(line);

  if (line.pinnedBatchId) {
    const pinned = byId.get(resolveBatchId(line.pinnedBatchId, byId));
    if (pinned?.status !== "active")
      return { ...result, blocked: "pinnedUnavailable" };
    if (isExpired(pinned.expiry, ctx.today))
      return { ...result, blocked: "pinnedExpired" };
    if (!batchFitsLevel(product, pinned, factor))
      return { ...result, blocked: "boxSize" };
    const qty = Math.min(need, Math.max(0, left(pinned.id)));
    take(pinned.id, qty);
    need -= qty;
    if (need > 0) result.pinnedShort = true;
  }

  // A box line takes only batches bought in the product's current box (§4b); the pool has no box.
  const fits = state.sellable.filter((b) => batchFitsLevel(product, b, factor));
  const sources: Array<string | null> = [null, ...fits.map((b) => b.id)];
  // A pack level: whole units, each from a single source.
  if (factor > 1 && need > 0) need = fill(sources, need, factor * 1000);
  // No source holds a whole unit: split, at the largest level that divides each part.
  if (need > 0) {
    const before = need;
    const steps = [
      ...levelsOf(product)
        .map((l) => l.base)
        .filter((base) => base < factor && factor % base === 0)
        .sort((a, b) => b - a)
        .map((base) => base * 1000),
      1,
    ];
    const splitFrom = new Set<string | null>();
    for (const step of steps) {
      if (need <= 0) break;
      need = fill(sources, need, step, splitFrom);
    }
    if (factor > 1 && need < before && splitFrom.size > 1)
      result.splitNotice = true;
  }

  if (need > 0) {
    // Sellable stock is there, but in another box size: sell it in strips instead (§4b).
    if (
      fits.length < state.sellable.length &&
      state.sellable.some((b) => !fits.includes(b) && left(b.id) > 0)
    )
      return { ...result, blocked: "boxSize" };
    const setAside = unsellableQty(product, own, ctx.today);
    if (setAside > 0 && setAside >= need)
      return { ...result, blocked: "onlyExpired" };
    // Stock not entered yet: from the pool, which goes below zero.
    take(null, need);
    if (!(product.stockStatus === "uncounted" || ctx.roleCanOverdraw))
      result.needsManager = true;
  }

  for (const [source, qty] of taken) {
    if (source === null)
      state.poolLeft.set(
        product.id,
        Math.max(0, (state.poolLeft.get(product.id) ?? 0) - qty),
      );
    else state.remaining.set(source, (state.remaining.get(source) ?? 0) - qty);
  }
  result.batches = partsOf(taken, byId);
  return result;

  /** Takes multiples of `step` from each source in turn; returns what is still needed. */
  function fill(
    from: Array<string | null>,
    needed: number,
    step: number,
    used?: Set<string | null>,
  ): number {
    let rest = needed;
    for (const source of from) {
      if (rest <= 0) break;
      const qty = Math.floor(Math.min(left(source), rest) / step) * step;
      if (qty <= 0) continue;
      take(source, qty);
      used?.add(source);
      rest -= qty;
    }
    return rest;
  }
}

/** A line's parts, in the order they were taken, with what each batch says about itself. */
function partsOf(
  taken: Map<string | null, number>,
  byId: ReadonlyMap<string, BatchRow>,
): AllocationPart[] {
  const parts: AllocationPart[] = [];
  for (const [batchId, qty] of taken) {
    if (qty <= 0) continue;
    if (batchId === null) {
      parts.push({ batchId: null, qty });
      continue;
    }
    const b = byId.get(batchId);
    const part: AllocationPart = { batchId, qty };
    if (b) {
      part.batchNo = b.batchNo;
      part.expiry = b.expiry;
      const anchor = mrpOf(b);
      if (anchor) {
        part.mrp = anchor.mrp;
        part.mrpPer = anchor.mrpPer;
      }
    }
    parts.push(part);
  }
  return parts;
}
