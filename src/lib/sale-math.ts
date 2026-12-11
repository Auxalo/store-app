import type { Sale } from "@/db/local/types";
import { divRound } from "./money";
import { stockQty } from "./packs";
import { lineTotal } from "./qty";

/**
 * Where the customer stands around this bill: what they owed before it (`before`, never negative)
 * and their balance after it (`after`: negative is an advance). Older sales only know the due before.
 */
export function saleStanding(sale: Sale): { before: number; after: number } {
  const hasBalance = sale.balanceBefore !== undefined;
  const before = hasBalance
    ? Math.max(0, sale.balanceBefore ?? 0)
    : (sale.previousDue ?? 0);
  const after = hasBalance
    ? (sale.balanceBefore ?? 0) +
      sale.due +
      (sale.creditUsed ?? 0) -
      (sale.toAccount ?? 0)
    : before + sale.due;
  return { before, after };
}

export interface SaleLineAmounts {
  /** Milli-units. */
  qty: number;
  /** Poisha per 1 unit. */
  unitPrice: number;
  /** Poisha taken off this line. */
  discount: number;
  /** Tax on this line in hundredths of a percent (2200 = 22%); 0 or absent = no tax. */
  taxRate?: number;
  /** The tax category's name, for the receipt ("IVA"). */
  taxName?: string;
}

/** The tax of one rate on a bill: what it is charged on (`base`, without tax) and the tax. */
export interface TaxLine {
  name: string;
  rate: number;
  base: number;
  tax: number;
}

export interface SaleTotals {
  subtotal: number;
  /** Cart-level discount actually applied (never more than the subtotal). */
  discount: number;
  total: number;
  /** All the tax in the bill (inside the prices, or added on top), and per rate. */
  tax: number;
  taxes: TaxLine[];
  /** What rounding the total added (+) or took off (−), so the total ends on 0 or 5 cents. */
  rounding: number;
  /** Paid from the customer's store credit (money they had paid ahead), never more than the total. */
  creditUsed: number;
  /** Amount received now, capped at what is left after store credit (change is not part of the sale). */
  paid: number;
  due: number;
}

/** What one line costs the customer: price × quantity, minus its discount, never negative. */
export function lineAmount(line: SaleLineAmounts): number {
  return Math.max(0, lineTotal(line.unitPrice, line.qty) - line.discount);
}

/**
 * What lowering a line's price below its list price takes off, in poisha. A raised price is not a
 * discount (0). The invoice shows the item at its list price and this cut as part of the discount.
 */
export function priceCut(line: {
  qty: number;
  listPrice: number;
  unitPrice: number;
}): number {
  return Math.max(
    0,
    lineTotal(line.listPrice, line.qty) - lineTotal(line.unitPrice, line.qty),
  );
}

/**
 * The single source of truth for sale totals. The cashier's screen, the local database and the
 * server all call this, so they can never disagree about what a sale came to.
 */
export function computeTotals(
  lines: SaleLineAmounts[],
  cartDiscount: number,
  tendered: number,
  creditUsed = 0,
  /** Saved on the sale (see roundingFor); 0 for a shop that does not round and for older sales. */
  rounding = 0,
  /** Prices include the tax (true) or the tax is added on top (false). */
  taxInclusive = true,
): SaleTotals {
  const subtotal = lines.reduce((sum, line) => sum + lineAmount(line), 0);
  const discount = Math.min(Math.max(0, cartDiscount), subtotal);
  const { tax, taxes } = billTaxes(lines, discount, taxInclusive);
  const total = Math.max(
    0,
    subtotal - discount + (taxInclusive ? 0 : tax) + rounding,
  );
  // Store credit pays first; money received covers the rest; what is left is the due.
  const credit = Math.min(Math.max(0, creditUsed), total);
  const paid = Math.min(Math.max(0, tendered), total - credit);
  return {
    subtotal,
    discount,
    total,
    tax,
    taxes,
    rounding: total - (subtotal - discount + (taxInclusive ? 0 : tax)),
    creditUsed: credit,
    paid,
    due: total - credit - paid,
  };
}

/**
 * How a shop rounds a bill's total (`store.cashRounding`, see src/lib/business-type.ts):
 *   - nearest: to the nearest multiple of the step (up or down), as euro shops do;
 *   - nearestCapped: the same, but never above what the goods are listed at (a pharmacy may never
 *     charge more than the printed MRP): when rounding up would, it rounds down instead;
 *   - down: always down (the customer never pays the odd poisha);
 *   - none: never rounded.
 */
export const CASH_ROUNDING_MODES = [
  "nearest",
  "nearestCapped",
  "down",
  "none",
] as const;
export type CashRoundingMode = (typeof CASH_ROUNDING_MODES)[number];

/**
 * What brings an amount to a multiple of `step` minor units (cash rounding). With 5 and the
 * nearest: 5,09 → 5,10 (+1), 65,02 → 65,00 (−2), 5,03 → 5,05 (+2), 5,07 → 5,05 (−2). 0 when not
 * rounding. `cap` (nearestCapped only) is the most the rounded amount may come to.
 */
export function cashRounding(
  amount: number,
  step: number,
  mode: CashRoundingMode = "nearest",
  cap?: number,
): number {
  if (!(step > 1) || mode === "none") return 0;
  const down = -(((amount % step) + step) % step) || 0;
  if (mode === "down") return down;
  const nearest = Math.round(amount / step) * step - amount;
  if (mode === "nearestCapped" && cap !== undefined && amount + nearest > cap)
    return down;
  return nearest;
}

/**
 * The rounding a sale gets: on its total after discounts and tax, never on the lines. With
 * nearestCapped, the cap is what the lines are listed at (their list price, else the price charged).
 * With tax inside the prices (every pharmacy) that is simply Σ lineTotal(listPrice, qty); with tax
 * added on top, the tax on it is added too, so the cap is never below what is charged before
 * rounding.
 */
export function roundingFor(
  lines: Array<SaleLineAmounts & { listPrice?: number }>,
  cartDiscount: number,
  step: number,
  taxInclusive = true,
  mode: CashRoundingMode = "nearest",
): number {
  const listed = lines.map((l) => ({
    ...l,
    unitPrice: l.listPrice ?? l.unitPrice,
    discount: 0,
  }));
  const cap = taxInclusive
    ? listed.reduce((sum, l) => sum + lineTotal(l.unitPrice, l.qty), 0)
    : computeTotals(listed, 0, 0, 0, 0, false).total;
  return cashRounding(
    computeTotals(lines, cartDiscount, 0, 0, 0, taxInclusive).total,
    step,
    mode,
    cap,
  );
}

/**
 * The amount each line really cost: its price × quantity less its own discount, less its share of
 * the bill discount (shared out by value, so the lines add up to subtotal − discount exactly).
 */
export function shareDiscount(
  lines: SaleLineAmounts[],
  billDiscount: number,
): number[] {
  const gross = lines.map(lineAmount);
  const subtotal = gross.reduce((a, b) => a + b, 0);
  const discount = Math.min(Math.max(0, billDiscount), subtotal);
  if (subtotal === 0 || discount === 0) return gross;
  let before = 0;
  let allocated = 0;
  return gross.map((g) => {
    before += g;
    const cumulative = divRound(discount * before, subtotal);
    const share = cumulative - allocated;
    allocated = cumulative;
    return g - share;
  });
}

/** The tax in (inclusive) or on top of (not inclusive) one line that came to `net`. */
export function lineTax(net: number, rate: number, inclusive: boolean): number {
  if (!(rate > 0) || net <= 0) return 0;
  return inclusive
    ? divRound(net * rate, 10_000 + rate)
    : divRound(net * rate, 10_000);
}

/** The tax of a bill, worked out line by line and added up per rate (so a return takes back exactly its share). */
export function billTaxes(
  lines: SaleLineAmounts[],
  billDiscount: number,
  inclusive: boolean,
): { tax: number; taxes: TaxLine[] } {
  if (!lines.some((l) => (l.taxRate ?? 0) > 0)) return { tax: 0, taxes: [] };
  const nets = shareDiscount(lines, billDiscount);
  const byRate = new Map<string, TaxLine>();
  lines.forEach((line, i) => {
    const rate = line.taxRate ?? 0;
    if (!(rate > 0)) return;
    const name = line.taxName ?? "";
    const tax = lineTax(nets[i], rate, inclusive);
    const key = `${name}|${rate}`;
    const row = byRate.get(key) ?? { name, rate, base: 0, tax: 0 };
    row.base += inclusive ? nets[i] - tax : nets[i];
    row.tax += tax;
    byRate.set(key, row);
  });
  const taxes = [...byRate.values()].sort((a, b) => b.rate - a.rate);
  return { tax: taxes.reduce((n, t) => n + t.tax, 0), taxes };
}

/**
 * How many items a bill has, for the receipt: whole pieces count one each (3 × milk = 3), a weighed
 * or measured line (1,250 kg) counts as one item.
 */
export function itemCount(lines: Array<{ qty: number }>): number {
  return lines.reduce((n, l) => n + (l.qty % 1000 === 0 ? l.qty / 1000 : 1), 0);
}

/**
 * Quantity of each product across all lines (the same product may appear on several lines), in
 * milli BASE units: a line sold in strips of 10 counts `qty × 10` (see stockQty). Lines without a
 * factor (every grocery line) count their quantity as it is.
 */
export function qtyByProduct(
  lines: Array<{ productId: string; qty: number; factor?: number | null }>,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const line of lines)
    totals.set(
      line.productId,
      (totals.get(line.productId) ?? 0) + stockQty(line),
    );
  return totals;
}

/**
 * Ids of the records a sale creates besides the sale itself. They are derived from the sale id,
 * so the device and the server always agree on them and a retry can never create a second copy.
 */
/**
 * The sale or purchase that kept this payment on the customer's or supplier's account (its id ends
 * ":p"), or null for an ordinary payment. Which of the two it is depends on the payment's party.
 */
export function saleIdOfPayment(paymentId: string): string | null {
  return paymentId.endsWith(":p") ? paymentId.slice(0, -2) : null;
}

/** True for a return or purchase that has been cancelled (older records have no status). */
export const isVoided = (doc: { status?: string } | null | undefined) =>
  doc?.status === "voided";

export const saleRecordIds = {
  item: (saleId: string, index: number) => `${saleId}:i${index}`,
  movement: (saleId: string, index: number) => `${saleId}:m${index}`,
  ledger: (saleId: string) => `${saleId}:l`,
  /** Money kept on the customer's account at the counter (an ordinary payment record). */
  payment: (saleId: string) => `${saleId}:p`,
  voidMovement: (saleId: string, index: number) => `${saleId}:vm${index}`,
  voidLedger: (saleId: string) => `${saleId}:vl`,
  /**
   * The movement of allocation `k` of line `index` (a line taken from several batches). A line with
   * one allocation (or none: every grocery line) keeps the plain `:m${index}`.
   */
  allocMovement: (saleId: string, index: number, k: number, count: number) =>
    count > 1 ? `${saleId}:m${index}.${k}` : `${saleId}:m${index}`,
  /** The cancellation of allocation `k` of line `index`, named the same way. */
  voidAllocMovement: (
    saleId: string,
    index: number,
    k: number,
    count: number,
  ) => (count > 1 ? `${saleId}:vm${index}.${k}` : `${saleId}:vm${index}`),
};
