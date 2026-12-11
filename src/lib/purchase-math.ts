import { divRound } from "./money";
import { stockQty } from "./packs";
import { computeTotals, type SaleTotals, shareDiscount } from "./sale-math";

/**
 * What a purchase costs, line by line: the money owed to the supplier and the cost each line adds
 * to stock (its "landed" cost). One set of rules for the purchase screen, the device, the server
 * and the overlays. Money in poisha, quantities in milli units.
 *
 * Free goods (a bonus "10 + 1") are counted in `freeQty`: the supplier is owed nothing for them,
 * but they come into stock, so the line's cost is spread over paid + free units.
 */

export interface PurchaseLineAmounts {
  /** Paid quantity, milli line units (may be 0 on a line that is only free goods). */
  qty: number;
  /** Poisha per one of the line's unit (0 on a free-only line). */
  unitCost: number;
  /** Poisha off this line. */
  discount?: number;
  /** Free quantity, milli line units. */
  freeQty?: number | null;
  /** Base units in one of the line's unit. */
  factor?: number | null;
}

const amounts = (lines: readonly PurchaseLineAmounts[]) =>
  lines.map((l) => ({
    qty: l.qty,
    unitPrice: l.unitCost,
    discount: l.discount ?? 0,
  }));

/** Milli BASE units a purchase line brings into stock: paid and free. */
export const purchaseLineBase = (l: {
  qty: number;
  freeQty?: number | null;
  factor?: number | null;
}) => stockQty({ qty: l.qty + (l.freeQty ?? 0), factor: l.factor });

/**
 * Shares `amount` over `weights` in proportion, from the running total (like shareDiscount), so the
 * shares add up to `amount` exactly.
 */
function shareBy(weights: number[], amount: number): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (amount === 0 || total <= 0) return weights.map(() => 0);
  let before = 0;
  let allocated = 0;
  return weights.map((w) => {
    before += w;
    const cumulative = divRound(amount * before, total);
    const share = cumulative - allocated;
    allocated = cumulative;
    return share;
  });
}

/**
 * The landed cost of each line, poisha: price × paid qty, less the line's discount, less its share
 * of the bill discount (shared by value, like a sale's), plus its share of `extraCost` (transport,
 * VAT on the invoice; by value, or by base quantity when nothing was paid). The lines add up to the
 * purchase total exactly. Free units add no cost of their own.
 */
export function landedCosts(
  lines: readonly PurchaseLineAmounts[],
  billDiscount: number,
  extraCost = 0,
): number[] {
  const nets = shareDiscount(amounts(lines), billDiscount);
  if (!(extraCost > 0)) return nets;
  const byValue = nets.some((n) => n > 0);
  const shares = shareBy(
    byValue ? nets : lines.map((l) => purchaseLineBase(l)),
    extraCost,
  );
  return nets.map((n, i) => n + shares[i]);
}

/**
 * A purchase's totals: subtotal, discount, total (= Σ landed costs), paid and what is still owed.
 * Free goods add nothing; `extraCost` is added to the total.
 */
export function purchaseTotals(
  lines: readonly PurchaseLineAmounts[],
  discount: number,
  paid: number,
  extraCost = 0,
): SaleTotals {
  const totals = computeTotals(amounts(lines), discount, paid);
  const extra = Math.max(0, extraCost);
  if (extra === 0) return totals;
  const total = totals.total + extra;
  const paidNow = Math.min(Math.max(0, paid), total);
  return { ...totals, total, paid: paidNow, due: total - paidNow };
}

/**
 * A purchase line that is more than a grocery line: a pack level, free goods or a batch. Such a
 * line is stored with its landed cost (returns are valued from it) and reprices its product per
 * base unit from what it really cost. Anything else is kept exactly as before. One rule for the
 * device handler, the overlays and the server.
 */
export const isPackPurchaseLine = (l: {
  factor?: number | null;
  freeQty?: number | null;
  batchId?: string | null;
}) => (l.factor ?? 1) !== 1 || (l.freeQty ?? 0) > 0 || !!l.batchId;

/**
 * The purchase price (poisha per unit of the product's base) a purchase line gives its product: a
 * pack line its landed cost over paid + free base units, a plain line its price per unit. Null for
 * a line that says nothing about the cost (only free goods, or no price).
 */
export function linePurchasePrice(
  line: PurchaseLineAmounts & { batchId?: string | null },
  landed: number,
): number | null {
  if (!(line.qty > 0) || !(line.unitCost > 0)) return null;
  if (!isPackPurchaseLine(line)) return line.unitCost;
  const base = purchaseLineBase(line);
  return base > 0 ? divRound(landed * 1000, base) : null;
}

/**
 * The landed cost per base unit of a line (a float: round it where it is used), e.g. a product's
 * new purchase price. Null for a line that brings nothing in.
 */
export function landedPerBase(landed: number, lineBase: number): number | null {
  return lineBase > 0 ? landed / (lineBase / 1000) : null;
}

/**
 * The value of `qtyBase` milli base units of a purchase line going back to the supplier: its share
 * of the line's landed cost. Worked out from the running total, so all returns of a line together
 * give back exactly its landed cost and never more.
 */
export function purchaseReturnValue(
  landed: number,
  lineBase: number,
  returnedBefore: number,
  qtyBase: number,
): number {
  if (lineBase <= 0) return 0;
  return (
    mulDivRound(landed, returnedBefore + qtyBase, lineBase) -
    mulDivRound(landed, returnedBefore, lineBase)
  );
}

/** round(a × b ÷ c), half away from zero, exact even when a × b is beyond 2^53. */
function mulDivRound(a: number, b: number, c: number): number {
  const product = a * b;
  if (Number.isSafeInteger(product)) return divRound(product, c);
  const zero = BigInt(0);
  const two = BigInt(2);
  const n = BigInt(a) * BigInt(b);
  const d = BigInt(c);
  const negative = n < zero !== d < zero;
  const an = n < zero ? -n : n;
  const ad = d < zero ? -d : d;
  const q = Number((two * an + ad) / (two * ad));
  return negative ? -q : q;
}
