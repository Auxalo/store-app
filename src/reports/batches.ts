import {
  allocCost,
  avgCost,
  type BatchRow,
  isSellable,
  poolQty,
} from "@/lib/batches";
import { addDays, isExpired, NO_EXPIRY } from "@/lib/expiry";
import { mrpOf } from "@/lib/packs";

/**
 * The pharmacy's stock reports, from batches: what expires when, what the stock is worth, and what
 * needs fixing. Pure, so the device (offline mode, src/reports/batches-local.ts) and the server
 * (online mode) give the same answer from the same records; a parity test holds them to it.
 *
 * Only products that keep batches (`trackBatch`) count; a grocery shop has none and gets empty
 * reports. Quantities are milli base units, money poisha. "Today" is the shop's (see todayYmd).
 */

/** What the reports read of a product. */
export interface ReportProduct {
  id: string;
  name?: string;
  nameBn?: string;
  stock: number;
  purchasePrice: number;
  mrp?: number | null;
  mrpPer?: number | null;
  trackBatch?: boolean | null;
  stockStatus?: "uncounted" | "tracked" | null;
  deletedAt?: string | null;
}

/** What the reports read of a batch. */
export interface ReportBatch extends BatchRow {
  stub?: boolean | null;
}

export interface Worth {
  /** Milli base units. */
  qty: number;
  /** At each batch's average cost (the pool at the product's purchase price). */
  cost: number;
  /** At the printed MRP (each batch's own; the pool at the product's). */
  mrp: number;
}

const zero = (): Worth => ({ qty: 0, cost: 0, mrp: 0 });

/** What `qty` is worth at an MRP printed for `mrpPer` base units (nothing without an MRP). */
function atMrp(
  anchor: { mrp?: number | null; mrpPer?: number | null },
  qty: number,
): number {
  const mrp = mrpOf(anchor);
  return mrp ? Math.round((mrp.mrp * qty) / (mrp.mrpPer * 1000)) : 0;
}

function add(into: Worth, qty: number, cost: number, mrp: number) {
  into.qty += qty;
  into.cost += cost;
  into.mrp += mrp;
}

/** The products that keep batches, by id (deleted ones still count: their stock is still there). */
function trackedProducts(products: readonly ReportProduct[]) {
  return new Map(
    products.filter((p) => p.trackBatch).map((p) => [p.id, p] as const),
  );
}

function batchesByProduct(batches: readonly ReportBatch[]) {
  const out = new Map<string, ReportBatch[]>();
  for (const b of batches) {
    const list = out.get(b.productId) ?? [];
    list.push(b);
    out.set(b.productId, list);
  }
  return out;
}

/** A batch's stock worth: at its average cost and its printed MRP (the product's when it has none). */
function batchWorth(b: ReportBatch, product: ReportProduct, qty: number) {
  return {
    cost: allocCost(avgCost(b, product.purchasePrice), qty),
    mrp: atMrp(mrpOf(b) ? b : product, qty),
  };
}

// ---------------------------------------------------------------------------------------------
// Expiry by month

export interface ExpiryBucket {
  /**
   * "expired"; a month "YYYY-MM" (this month and the next 11); "later" (beyond); "none" (no expiry
   * printed); "unknown" (stock in no batch: not entered yet, its expiry is not known).
   */
  key: string;
  /** Batches in it (the "unknown" bucket counts products). */
  count: number;
  worth: Worth;
}

/** The months a report shows: this month and the next 11 ("YYYY-MM"). */
export function nextMonths(today: string, count = 12): string[] {
  const months: string[] = [];
  let year = Number(today.slice(0, 4));
  let month = Number(today.slice(5, 7));
  for (let i = 0; i < count; i++) {
    months.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

/**
 * Stock on the shelf by when it expires: already expired, each of the next 12 months, later, no
 * expiry printed, and unknown (a product's stock that is in no batch). Batches that hold nothing
 * (or less than nothing) and merged ones are left out; quarantined stock is counted where its
 * expiry puts it.
 */
export function expiryByMonth(
  products: readonly ReportProduct[],
  batches: readonly ReportBatch[],
  today: string,
): ExpiryBucket[] {
  const tracked = trackedProducts(products);
  const months = nextMonths(today);
  const keys = ["expired", ...months, "later", "none", "unknown"];
  const buckets = new Map<string, ExpiryBucket>(
    keys.map((key) => [key, { key, count: 0, worth: zero() }]),
  );
  const last = months[months.length - 1];
  for (const b of batches) {
    const product = tracked.get(b.productId);
    if (!product || b.qty <= 0 || b.status === "merged") continue;
    const month = b.expiry.slice(0, 7);
    const key =
      b.expiry >= NO_EXPIRY
        ? "none"
        : isExpired(b.expiry, today)
          ? "expired"
          : month > last
            ? "later"
            : month;
    const bucket = buckets.get(key);
    if (!bucket) continue;
    const w = batchWorth(b, product, b.qty);
    bucket.count += 1;
    add(bucket.worth, b.qty, w.cost, w.mrp);
  }
  const own = batchesByProduct(batches);
  const unknown = buckets.get("unknown") as ExpiryBucket;
  for (const product of tracked.values()) {
    const pool = poolQty(product, own.get(product.id) ?? []);
    if (pool <= 0) continue;
    unknown.count += 1;
    add(
      unknown.worth,
      pool,
      allocCost(product.purchasePrice, pool),
      atMrp(product, pool),
    );
  }
  return keys.map((key) => buckets.get(key) as ExpiryBucket);
}

// ---------------------------------------------------------------------------------------------
// Stock value

export interface StockValue {
  /** Can be sold today: active, not expired. */
  sellable: Worth;
  /** Expired, still on the shelf (to write off or return to the company). */
  expired: Worth;
  /** Set aside: quarantined or recalled (not expired). */
  setAside: Worth;
  /** Stock in no batch (positive pools). */
  pool: Worth;
  /** Batches below zero, counted as zero here (footnote: "n batches below zero"). */
  negativeBatches: number;
}

/**
 * What the stock is worth, at batch cost and at batch MRP, kept apart by whether it can be sold.
 * A batch below zero (two phones sold the last strip offline) counts as zero, and is counted in
 * the footnote instead.
 */
export function stockValue(
  products: readonly ReportProduct[],
  batches: readonly ReportBatch[],
  today: string,
): StockValue {
  const tracked = trackedProducts(products);
  const out: StockValue = {
    sellable: zero(),
    expired: zero(),
    setAside: zero(),
    pool: zero(),
    negativeBatches: 0,
  };
  for (const b of batches) {
    const product = tracked.get(b.productId);
    if (!product || b.status === "merged") continue;
    if (b.qty < 0) {
      out.negativeBatches += 1;
      continue;
    }
    if (b.qty === 0) continue;
    const w = batchWorth(b, product, b.qty);
    const into = isSellable(b, today)
      ? out.sellable
      : isExpired(b.expiry, today)
        ? out.expired
        : out.setAside;
    add(into, b.qty, w.cost, w.mrp);
  }
  const own = batchesByProduct(batches);
  for (const product of tracked.values()) {
    const pool = poolQty(product, own.get(product.id) ?? []);
    if (pool > 0)
      add(
        out.pool,
        pool,
        allocCost(product.purchasePrice, pool),
        atMrp(product, pool),
      );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Stock problems and exceptions

export type StockProblemKind =
  /** A batch below zero: more was sold from it than it held (offline phones). */
  | "negativeBatch"
  /** A product's stock outside batches below zero: sold before it was entered. */
  | "negativePool"
  /** A batch a sale named that was never entered (its details came from the sale). */
  | "stub"
  /** A purchase said a higher MRP than the batch has (not applied; the owner decides). */
  | "mrpMismatch";

export interface StockProblem {
  kind: StockProblemKind;
  productId: string;
  batchId?: string;
  /** The quantity concerned (milli base units; below zero for a negative batch or pool). */
  qty?: number;
  purchaseId?: string;
}

export interface StockProblems {
  problems: StockProblem[];
  /** Products whose opening stock has not been entered yet ("শুরুর স্টক বাকি"). */
  uncounted: number;
}

/** A purchase line the server flagged (what the problems list reads of it). */
export interface FlaggedPurchaseItem {
  purchaseId: string;
  productId: string;
  batchId?: string | null;
  flags?: string[] | null;
}

const problemOrder: Record<StockProblemKind, number> = {
  negativeBatch: 0,
  negativePool: 1,
  stub: 2,
  mrpMismatch: 3,
};

/**
 * What needs fixing on the Expiry screen's "স্টকে সমস্যা" (stock problems) tab. Products still
 * uncounted are left out of it (their pool may well be below zero) and only counted.
 */
export function stockProblems(
  products: readonly ReportProduct[],
  batches: readonly ReportBatch[],
  purchaseItems: readonly FlaggedPurchaseItem[] = [],
): StockProblems {
  const tracked = trackedProducts(products);
  const problems: StockProblem[] = [];
  let uncounted = 0;
  for (const product of tracked.values())
    if (!product.deletedAt && product.stockStatus === "uncounted")
      uncounted += 1;
  const counted = (productId: string) => {
    const p = tracked.get(productId);
    return !!p && p.stockStatus !== "uncounted";
  };
  for (const b of batches) {
    if (!counted(b.productId) || b.status === "merged") continue;
    if (b.qty < 0)
      problems.push({
        kind: "negativeBatch",
        productId: b.productId,
        batchId: b.id,
        qty: b.qty,
      });
    if (b.stub)
      problems.push({ kind: "stub", productId: b.productId, batchId: b.id });
  }
  const own = batchesByProduct(batches);
  for (const product of tracked.values()) {
    if (!counted(product.id)) continue;
    const pool = poolQty(product, own.get(product.id) ?? []);
    if (pool < 0)
      problems.push({ kind: "negativePool", productId: product.id, qty: pool });
  }
  for (const item of purchaseItems)
    if (item.flags?.includes("mrpMismatch"))
      problems.push({
        kind: "mrpMismatch",
        productId: item.productId,
        purchaseId: item.purchaseId,
        ...(item.batchId ? { batchId: item.batchId } : {}),
      });
  problems.sort(
    (a, b) =>
      problemOrder[a.kind] - problemOrder[b.kind] ||
      (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0) ||
      ((a.batchId ?? "") < (b.batchId ?? "")
        ? -1
        : (a.batchId ?? "") > (b.batchId ?? "")
          ? 1
          : 0) ||
      ((a.purchaseId ?? "") < (b.purchaseId ?? "") ? -1 : 0),
  );
  return { problems, uncounted };
}

export interface SaleException {
  saleId: string;
  invoiceNo: string;
  createdAt: string;
  flags: string[];
}

/** Sales the server flagged when they arrived ("ব্যতিক্রম": expired batch, stale MRP, ...), newest first. */
export function saleExceptions(
  sales: ReadonlyArray<{
    id: string;
    invoiceNo: string;
    createdAt: string;
    flags?: string[] | null;
  }>,
): SaleException[] {
  return sales
    .filter((s) => (s.flags?.length ?? 0) > 0)
    .map((s) => ({
      saleId: s.id,
      invoiceNo: s.invoiceNo,
      createdAt: s.createdAt,
      flags: [...(s.flags ?? [])],
    }))
    .sort((a, b) =>
      a.createdAt < b.createdAt
        ? 1
        : a.createdAt > b.createdAt
          ? -1
          : a.saleId < b.saleId
            ? 1
            : -1,
    );
}

// ---------------------------------------------------------------------------------------------
// All of it

export interface BatchReports {
  today: string;
  expiry: ExpiryBucket[];
  value: StockValue;
  problems: StockProblems;
  /** Expiring within the next 30 days (the dashboard card). */
  expiringSoon: { count: number; worth: Worth };
}

/** Batches with stock that expire from today to 30 days ahead. */
export function expiringWithin(
  products: readonly ReportProduct[],
  batches: readonly ReportBatch[],
  today: string,
  days = 30,
): { count: number; worth: Worth } {
  const tracked = trackedProducts(products);
  const until = addDays(today, days);
  const out = { count: 0, worth: zero() };
  for (const b of batches) {
    const product = tracked.get(b.productId);
    if (!product || b.qty <= 0 || b.status === "merged") continue;
    if (isExpired(b.expiry, today) || b.expiry > until) continue;
    const w = batchWorth(b, product, b.qty);
    out.count += 1;
    add(out.worth, b.qty, w.cost, w.mrp);
  }
  return out;
}

export function batchReports(
  products: readonly ReportProduct[],
  batches: readonly ReportBatch[],
  purchaseItems: readonly FlaggedPurchaseItem[],
  today: string,
): BatchReports {
  return {
    today,
    expiry: expiryByMonth(products, batches, today),
    value: stockValue(products, batches, today),
    problems: stockProblems(products, batches, purchaseItems),
    expiringSoon: expiringWithin(products, batches, today),
  };
}

/** The reports for someone who may not see costs: every cost figure is 0. */
export function hideBatchCost(reports: BatchReports): BatchReports {
  const hide = (w: Worth): Worth => ({ ...w, cost: 0 });
  return {
    ...reports,
    expiry: reports.expiry.map((b) => ({ ...b, worth: hide(b.worth) })),
    value: {
      ...reports.value,
      sellable: hide(reports.value.sellable),
      expired: hide(reports.value.expired),
      setAside: hide(reports.value.setAside),
      pool: hide(reports.value.pool),
    },
    expiringSoon: {
      ...reports.expiringSoon,
      worth: hide(reports.expiringSoon.worth),
    },
  };
}
