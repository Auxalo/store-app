import {
  type BatchRow,
  batchIdentity,
  batchIdFor,
  batchKey,
  poolQty,
} from "@/lib/batches";
import {
  daysLeft,
  isExpired,
  NO_EXPIRY,
  parseExpiry,
  SHORT_EXPIRY_AT_PURCHASE_DAYS,
} from "@/lib/expiry";
import { divRound } from "@/lib/money";
import { bnToEn } from "@/lib/numerals";
import { levelsOf, mrpOf, type PackLevel } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import type { UnitCode } from "@/lib/units";

/**
 * One row of the pharmacy purchase / opening-stock grid (plan §7.4, §7.5), and what it turns into:
 * a `purchase.create` line or a `stock.opening` line. Pure, so the grid and its tests agree.
 * Money in poisha, quantities in milli units of the row's level.
 */

export interface RowProduct {
  id: string;
  name: string;
  unit: UnitCode;
  packs?: readonly PackLevel[] | null;
  purchasePrice: number;
  mrp?: number | null;
  mrpPer?: number | null;
  trackBatch?: boolean | null;
  stock: number;
}

export interface GridRow {
  key: string;
  product: RowProduct;
  /** Base units in one of the row's level (the box on this invoice when it differs). */
  factor: number;
  /** Set when this invoice's box differs from the product's box: the batch's `boxBase`. */
  boxBase?: number;
  /** Milli units paid for (opening stock: counted). */
  qty: number;
  /** Milli units free (bonus). */
  freeQty: number;
  /** TP per one of the level (opening stock: optional cost, 0 = unknown). */
  unitCost: number | null;
  /** Discount as typed, in percent ("2", "2.5"). */
  discountPct: string;
  expiryText: string;
  /** "মেয়াদ লেখা নেই": no expiry printed. */
  noExpiry: boolean;
  batchNo: string;
  /** Printed MRP for `mrpPer` base units; null when none. */
  mrp: number | null;
  mrpPer: number;
  /** The person confirmed an MRP far from the last batch's. */
  mrpConfirmed?: boolean;
  /** The person kept their expiry for a batch already recorded with another one. */
  expiryConfirmed?: boolean;
}

export type ExpiryIssue =
  | "required"
  | "format"
  | "month"
  | "day"
  | "tooFar"
  | "expired";

export interface RowCheck {
  /** "YYYY-MM-DD" (NO_EXPIRY for none), or null when the row has no batch or no valid expiry. */
  expiry: string | null;
  expiryIssue?: ExpiryIssue;
  /** Expires within 180 days of today (amber; saving still allowed). */
  shortExpiry: boolean;
  /** A batch of this product with the same batch no. but another expiry (asks to correct). */
  mismatch?: BatchRow;
  /** The MRP is more than 20% away from the last batch's (asks to confirm). */
  mrpFar: boolean;
  /** Cost missing or zero on a paid purchase row. */
  costMissing: boolean;
  /** Nothing to bring in. */
  qtyMissing: boolean;
  /** Line discount in poisha. */
  discount: number;
  /** The discount is more than the row is worth, or not a number. */
  discountBad: boolean;
  /** Whether anything stops saving. */
  blocking: boolean;
}

/** Percent text → basis points (2.5 → 250), or null when it is not a number from 0 to 100. */
export function percentToBp(text: string): number | null {
  const clean = bnToEn(text).replace(/[%\s]/g, "");
  if (clean === "") return 0;
  if (!/^\d+(\.\d{0,2})?$/.test(clean)) return null;
  const bp = Math.round(Number(clean) * 100);
  return bp <= 10_000 ? bp : null;
}

/** The newest batch of a product (the one Ctrl+D copies, and the MRP is compared with). */
export function lastBatch<B extends BatchRow>(batches: readonly B[]): B | null {
  let last: B | null = null;
  for (const b of batches) {
    if (b.status === "merged" || b.receivedAt === "1970-01-01") continue;
    if (!last || b.receivedAt > last.receivedAt) last = b;
  }
  return last;
}

/** An MRP per one base unit (a float, for comparing two MRPs printed for different sizes). */
const perBase = (mrp: number, mrpPer: number) => mrp / Math.max(1, mrpPer);

/** More than 20% away from the last batch's MRP (guards against typing 45 for 455). */
export function mrpFarFrom(
  row: Pick<GridRow, "mrp" | "mrpPer">,
  last: { mrp?: number | null; mrpPer?: number | null } | null,
): boolean {
  if (row.mrp === null || !last?.mrp) return false;
  const a = perBase(row.mrp, row.mrpPer);
  const b = perBase(last.mrp, last.mrpPer ?? 1);
  return Math.abs(a - b) > b * 0.2;
}

/** The row's MRP prefill: the product's own default, printed for its own size. */
export function defaultMrp(p: RowProduct): {
  mrp: number | null;
  mrpPer: number;
} {
  const anchor = mrpOf(p);
  return anchor
    ? { mrp: anchor.mrp, mrpPer: anchor.mrpPer }
    : { mrp: null, mrpPer: 1 };
}

/** The box level of a product, or null. */
export const boxLevelOf = (p: RowProduct) =>
  p.packs?.find((l) => l.unit === "box") ?? null;
/** The strip level of a product, or null. */
export const stripLevelOf = (p: RowProduct) =>
  p.packs?.find((l) => l.unit === "strip") ?? null;

/**
 * How many tablets a pasted opening row's MRP and cost are for. A medicine the shop already has
 * keeps its own packs: a row that leaves the sizes blank is per its strip (else its box), and a
 * row whose sizes differ from them is refused (a different strip is a different product, N19).
 * A new medicine takes the row's sizes.
 */
export function openingPackOf(
  product: RowProduct | undefined,
  row: { strip: number; box: number },
): { mrpPer: number } | { problem: "strip" | "box" } {
  if (!product) return { mrpPer: row.strip || row.box || 1 };
  const strip = stripLevelOf(product)?.base ?? 0;
  const box = boxLevelOf(product)?.base ?? 0;
  if (row.strip && row.strip !== strip) return { problem: "strip" };
  if (row.box && row.box !== box) return { problem: "box" };
  return { mrpPer: strip || box || 1 };
}

/** A new row for a product: its biggest level (a box), the last cost, its default MRP. */
export function newRow(
  key: string,
  p: RowProduct,
  mode: "purchase" | "opening",
): GridRow {
  const levels = levelsOf(p);
  const factor =
    mode === "purchase"
      ? levels[levels.length - 1].base
      : (stripLevelOf(p)?.base ?? 1);
  return {
    key,
    product: p,
    factor,
    qty: 1000,
    freeQty: 0,
    unitCost: p.purchasePrice > 0 ? p.purchasePrice * factor : null,
    discountPct: "",
    expiryText: "",
    noExpiry: false,
    batchNo: "",
    ...defaultMrp(p),
  };
}

/** Checks one row against today and the product's batches. */
export function checkRow(
  row: GridRow,
  mode: "purchase" | "opening",
  today: string,
  batches: readonly BatchRow[],
): RowCheck {
  const tracked = !!row.product.trackBatch;
  let expiry: string | null = null;
  let expiryIssue: ExpiryIssue | undefined;
  let shortExpiry = false;
  if (tracked) {
    if (row.noExpiry) expiry = NO_EXPIRY;
    else if (row.expiryText.trim() === "") expiryIssue = "required";
    else {
      const parsed = parseExpiry(row.expiryText, { kind: "expiry", today });
      if (typeof parsed === "string") {
        if (isExpired(parsed, today)) expiryIssue = "expired";
        else {
          expiry = parsed;
          shortExpiry = daysLeft(parsed, today) < SHORT_EXPIRY_AT_PURCHASE_DAYS;
        }
      } else expiryIssue = parsed.error === "empty" ? "required" : parsed.error;
    }
  }

  const key = batchKey(row.batchNo);
  const mismatch =
    tracked && expiry && key
      ? batches.find(
          (b) =>
            b.status !== "merged" &&
            batchKey(b.batchNo) === key &&
            b.expiry !== expiry,
        )
      : undefined;
  const mrpFar =
    tracked && !row.mrpConfirmed && mrpFarFrom(row, lastBatch(batches));

  const gross = lineTotal(row.unitCost ?? 0, row.qty);
  const bp = percentToBp(row.discountPct);
  const discount = bp === null ? 0 : divRound(gross * bp, 10_000);
  const discountBad = bp === null || discount > gross;
  const qtyMissing = row.qty + (mode === "purchase" ? row.freeQty : 0) <= 0;
  const costMissing =
    mode === "purchase" && row.qty > 0 && !((row.unitCost ?? 0) >= 1);

  return {
    expiry,
    expiryIssue,
    shortExpiry,
    mismatch: mismatch && !row.expiryConfirmed ? mismatch : undefined,
    mrpFar,
    costMissing,
    qtyMissing,
    discount,
    discountBad,
    blocking:
      !!expiryIssue ||
      qtyMissing ||
      costMissing ||
      discountBad ||
      mrpFar ||
      (!!mismatch && !row.expiryConfirmed),
  };
}

/** The batch a row comes into (null: no batch, the product does not keep them). */
export function rowBatchId(
  storeId: string,
  row: GridRow,
  expiry: string | null,
): string | null {
  if (!row.product.trackBatch || expiry === null) return null;
  return batchIdFor(
    storeId,
    row.product.id,
    batchIdentity({ batchNo: batchNoOf(row), expiry }),
  );
}

/** The batch no. as printed on the strip: upper case, whatever the phone keyboard typed. */
export const batchNoOf = (row: Pick<GridRow, "batchNo">) =>
  row.batchNo.trim().toUpperCase();

const mrpFields = (row: GridRow) =>
  row.mrp !== null && row.mrp > 0 ? { mrp: row.mrp, mrpPer: row.mrpPer } : {};

/** A row as a `purchase.create` line (check it first). */
export function purchaseLineOf(storeId: string, row: GridRow, check: RowCheck) {
  const tracked = !!row.product.trackBatch;
  return {
    productId: row.product.id,
    productName: row.product.name,
    productNameBn: "",
    unit: unitOfFactor(row),
    factor: row.factor,
    qty: row.qty,
    freeQty: row.freeQty,
    unitCost: row.qty > 0 ? (row.unitCost ?? 0) : 0,
    discount: check.discount,
    batchNo: tracked ? batchNoOf(row) : "",
    expiry: tracked ? check.expiry : null,
    mfgDate: null,
    ...(tracked ? mrpFields(row) : {}),
    batchId: rowBatchId(storeId, row, check.expiry),
    ...(row.boxBase ? { boxBase: row.boxBase } : {}),
  };
}

/** A row as a `stock.opening` line (check it first). */
export function openingLineOf(storeId: string, row: GridRow, check: RowCheck) {
  const tracked = !!row.product.trackBatch;
  return {
    productId: row.product.id,
    productName: row.product.name,
    unit: unitOfFactor(row),
    factor: row.factor,
    qty: row.qty,
    batchId: rowBatchId(storeId, row, check.expiry),
    batchNo: tracked ? batchNoOf(row) : "",
    expiry: tracked ? check.expiry : null,
    mfgDate: null,
    ...(tracked ? mrpFields(row) : {}),
    ...(row.boxBase ? { boxBase: row.boxBase } : {}),
    ...(row.unitCost && row.unitCost > 0 ? { unitCost: row.unitCost } : {}),
  };
}

/**
 * A row's box set to `n` base units ("এই চালানে বক্স = ৫১×১০?"): the row counts in that box, its
 * TP per box follows, and an MRP printed per box is now per THIS box (a 510-tablet box's MRP is
 * not the price of 500 tablets).
 */
export function boxSizePatch(
  row: Pick<GridRow, "factor" | "boxBase" | "unitCost" | "mrpPer">,
  n: number,
  productBox: number,
): Partial<GridRow> {
  const size = row.boxBase ?? productBox;
  const perBase =
    row.unitCost !== null ? row.unitCost / Math.max(1, row.factor) : null;
  return {
    factor: n,
    boxBase: n === productBox ? undefined : n,
    unitCost: perBase !== null ? Math.round(perBase * n) : null,
    ...(row.mrpPer === size ? { mrpPer: n, mrpConfirmed: false } : {}),
  };
}

/** The unit a row is counted in: its level's unit (a box of another size is still a box). */
export function unitOfFactor(
  row: Pick<GridRow, "product" | "factor" | "boxBase">,
) {
  if (row.boxBase) return "box" as UnitCode;
  return (
    levelsOf(row.product).find((l) => l.base === row.factor)?.unit ??
    row.product.unit
  );
}

/**
 * Plan N12: a purchase that raises a product's MRP while it still has stock outside any batch turns
 * that stock into an "old stock" batch at the old MRP. The same rule the device handler applies.
 */
export function poolConversionsFor(
  rows: ReadonlyArray<GridRow>,
  batchesOf: (productId: string) => readonly BatchRow[] | undefined,
  oldStockId: (productId: string) => string,
) {
  const out: Array<{
    productId: string;
    batchId: string;
    mrp: number;
    mrpPer: number;
  }> = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const p = row.product;
    if (seen.has(p.id) || !p.trackBatch) continue;
    const old = mrpOf(p);
    const own = batchesOf(p.id);
    if (!old || !own) continue;
    const raised = rows.some(
      (r) =>
        r.product.id === p.id &&
        r.mrp !== null &&
        perBase(r.mrp, r.mrpPer) > perBase(old.mrp, old.mrpPer),
    );
    if (!raised || poolQty(p, own) <= 0) continue;
    seen.add(p.id);
    out.push({
      productId: p.id,
      batchId: oldStockId(p.id),
      mrp: old.mrp,
      mrpPer: old.mrpPer,
    });
  }
  return out;
}
