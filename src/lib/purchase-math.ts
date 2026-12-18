import { divRound } from "./money";
import { bnToEn } from "./numerals";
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
  /**
   * A cross-product bonus ("10 boxes of X, 1 box of Y free"): on the free line, the index of the
   * paid line it came with. Only moves cost when the purchase says `moveBonusValue`.
   */
  bonusForLine?: number | null;
  /** The printed MRP for `mrpPer` base units (weighs a bonus line's share of the cost). */
  mrp?: number | null;
  mrpPer?: number | null;
}

/** Options of a purchase that change how its cost lands on its lines. */
export interface LandedOptions {
  /**
   * Share each paid line's landed cost with the free lines that came with it (`bonusForLine`), so
   * the bonus product does not come in at zero cost. Off by default (and on every older purchase).
   */
  moveBonusValue?: boolean | null;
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
export function shareBy(weights: readonly number[], amount: number): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (amount === 0 || total <= 0) return weights.map(() => 0);
  let before = 0;
  let allocated = 0;
  return weights.map((w) => {
    before += w;
    const cumulative = mulDivRound(amount, before, total);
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
  options: LandedOptions = {},
): number[] {
  const nets = shareDiscount(amounts(lines), billDiscount);
  let landed = nets;
  if (extraCost > 0) {
    const byValue = nets.some((n) => n > 0);
    const shares = shareBy(
      byValue ? nets : lines.map((l) => purchaseLineBase(l)),
      extraCost,
    );
    landed = nets.map((n, i) => n + shares[i]);
  }
  return options.moveBonusValue ? moveBonusCosts(lines, landed) : landed;
}

/**
 * Whether line `i` is a valid cross-product bonus: a free-only line naming another line of the
 * purchase that is paid for. The schema refuses anything else; the math ignores it.
 */
export function isBonusLine(
  lines: readonly PurchaseLineAmounts[],
  i: number,
): boolean {
  const target = lines[i]?.bonusForLine;
  if (target === null || target === undefined) return false;
  const line = lines[i];
  const paid = lines[target];
  return (
    Number.isInteger(target) &&
    target !== i &&
    !!paid &&
    line.qty === 0 &&
    paid.qty > 0 &&
    (paid.bonusForLine ?? null) === null
  );
}

/**
 * The weight of a line in its group's cost: its value at MRP (milli-poisha) when every line of the
 * group has an MRP, else its base quantity.
 */
function bonusWeights(lines: readonly PurchaseLineAmounts[]): number[] {
  const withMrp = lines.every((l) => (l.mrp ?? 0) > 0 && (l.mrpPer ?? 0) > 0);
  return lines.map((l) =>
    withMrp
      ? mulDivRound(l.mrp ?? 0, purchaseLineBase(l), l.mrpPer ?? 1)
      : purchaseLineBase(l),
  );
}

/**
 * Cross-product bonus with "move value" on (plan §7.1): each paid line's landed cost is shared
 * between it and the free lines that name it, by value at MRP (or by base quantity when an MRP is
 * missing). Cumulative shares, so each group (and the purchase) adds up exactly as before.
 */
export function moveBonusCosts(
  lines: readonly PurchaseLineAmounts[],
  landed: readonly number[],
): number[] {
  const out = [...landed];
  const groups = new Map<number, number[]>();
  lines.forEach((l, i) => {
    if (!isBonusLine(lines, i)) return;
    const target = l.bonusForLine as number;
    const members = groups.get(target) ?? [target];
    members.push(i);
    groups.set(target, members);
  });
  for (const members of groups.values()) {
    const pool = members.reduce((sum, i) => sum + landed[i], 0);
    const shares = shareBy(bonusWeights(members.map((i) => lines[i])), pool);
    // Nothing to weigh by (no MRP and no quantity): the paid line keeps it all.
    if (shares.every((s) => s === 0)) continue;
    members.forEach((i, k) => {
      out[i] = shares[k];
    });
  }
  return out;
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
 * Which lines of a purchase are stored with their landed cost (returns are valued from it) and
 * reprice their product from it: every pack line (isPackPurchaseLine), and every line whose landed
 * cost is not simply what was paid for it, i.e. all lines of a purchase with an `extraCost`, and
 * both sides of a cross-product bonus whose value was moved (`moveBonusValue`). Without this a plain
 * line would keep its price paid while its free line took a share of it, and the purchase's lines
 * would no longer add up to its total. One rule for the device, the overlays and the server.
 */
export function landedLineFlags(
  lines: readonly (PurchaseLineAmounts & { batchId?: string | null })[],
  extraCost = 0,
  options: LandedOptions = {},
): boolean[] {
  const moved = new Set<number>();
  if (options.moveBonusValue)
    lines.forEach((l, i) => {
      if (!isBonusLine(lines, i)) return;
      moved.add(i);
      moved.add(l.bonusForLine as number);
    });
  return lines.map(
    (l, i) => isPackPurchaseLine(l) || extraCost > 0 || moved.has(i),
  );
}

/**
 * The purchase price (poisha per unit of the product's base) a purchase line gives its product: a
 * line stored with its landed cost (`landedLine`, see landedLineFlags) its landed cost over paid +
 * free base units, a plain line its price per unit. Null for a line that says nothing about the
 * cost (only free goods that took no share of any cost, or no price).
 */
export function linePurchasePrice(
  line: PurchaseLineAmounts & { batchId?: string | null },
  landed: number,
  landedLine: boolean = isPackPurchaseLine(line),
): number | null {
  const paid = line.qty > 0 && line.unitCost > 0;
  if (!landedLine) return paid ? line.unitCost : null;
  // A free-only line has a cost only when a share was moved onto it (cross bonus, extra cost).
  if (!paid && !(landed > 0)) return null;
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

// ---------------------------------------------------------------------------------------------
// Due date (credit days, plan §7.4): when the supplier expects to be paid for a purchase.

const DAY_MS = 86_400_000;
const dayNumber = (ymd: string) => Date.parse(`${ymd}T00:00:00Z`) / DAY_MS;

/** The most credit days the purchase form takes (about ten years). */
export const MAX_CREDIT_DAYS = 3650;

/**
 * Credit days as typed: Bangla or ASCII digits (anything else dropped), capped at MAX_CREDIT_DAYS.
 * Null when no digit was typed.
 */
export function parseCreditDays(text: string): number | null {
  const digits = bnToEn(text).replace(/[^0-9]/g, "");
  return digits === "" ? null : Math.min(Number(digits), MAX_CREDIT_DAYS);
}

/** The due date `creditDays` after the purchase date ("YYYY-MM-DD"). */
export function dueDateAfter(date: string, creditDays: number): string {
  const days = Math.max(0, Math.round(creditDays));
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Days until a purchase's due date, from `today` (both "YYYY-MM-DD", the shop's days): 5 = due in
 * 5 days, 0 = due today, negative = that many days overdue. Null without a due date.
 */
export function daysUntilDue(
  dueDate: string | null | undefined,
  today: string,
): number | null {
  if (!dueDate) return null;
  const d = dayNumber(dueDate) - dayNumber(today);
  return Number.isFinite(d) ? Math.round(d) : null;
}

export type DueState = "none" | "upcoming" | "today" | "overdue";

/** How a purchase's due date stands (nothing owed: "none", whatever the date). */
export function dueState(
  p: { dueDate?: string | null; due: number },
  today: string,
): DueState {
  const days = p.due > 0 ? daysUntilDue(p.dueDate, today) : null;
  if (days === null) return "none";
  return days < 0 ? "overdue" : days === 0 ? "today" : "upcoming";
}
