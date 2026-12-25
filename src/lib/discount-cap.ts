import { can, type Role } from "@/auth/permissions";
import type { PharmacyPolicy } from "./business-type";
import { divRound } from "./money";
import { lineTotal } from "./qty";
import { lineAmount, priceCut } from "./sale-math";

/**
 * Discount limits (plan §8.4, Phase 2): the product's own limit, the company's cap, the customer's
 * own share and the cashier's cap on a whole bill. Pure, so the counter, online `prepare` and the
 * server's flag on a pushed sale (`capExceeded`) agree. Shares are basis points (1000 = 10%), money
 * poisha, quantities milli-units.
 */

/** Who the cashier cap applies to: anyone who may not change prices (a cashier). */
export const CAP_EXEMPT_PERMISSION = "sale.priceOverride" as const;
export const capApplies = (role: Role | undefined) =>
  !can(role, CAP_EXEMPT_PERMISSION);

/** Who may set a customer's own discount (owner and manager). */
export const CUSTOMER_DISCOUNT_PERMISSION = "sale.priceOverride" as const;
export const mayEditCustomerDiscount = (role: Role | undefined) =>
  can(role, CUSTOMER_DISCOUNT_PERMISSION);

const clampBp = (bp: number) =>
  Math.min(10_000, Math.max(0, Number.isFinite(bp) ? Math.floor(bp) : 0));

/** A customer's own share as it applies: none, unless it is a whole 1..10000. */
export const customerBpOf = (value: unknown): number | null =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value > 0 &&
  value <= 10_000
    ? value
    : null;

/**
 * The most a line of this product may get off, in bp: the lower of the product's own limit
 * (`maxDiscountBp`: 0 = never discounted, absent/null = none of its own) and its company's cap in
 * the policy. Null: no limit at all.
 */
export function lineCapBp(
  product: { maxDiscountBp?: number | null; companyId?: string | null },
  policy: Pick<PharmacyPolicy, "companyMaxDiscountBp">,
): number | null {
  const own =
    typeof product.maxDiscountBp === "number"
      ? clampBp(product.maxDiscountBp)
      : null;
  const company = product.companyId
    ? policy.companyMaxDiscountBp[product.companyId]
    : undefined;
  const companyCap = typeof company === "number" ? clampBp(company) : null;
  if (own === null) return companyCap;
  if (companyCap === null) return own;
  return Math.min(own, companyCap);
}

/** A share kept within a line's cap. */
export const cappedBp = (bp: number, cap: number | null) =>
  cap === null ? clampBp(bp) : Math.min(clampBp(bp), cap);

/**
 * The share a line gets when it is added: the customer's own share when they have one (it replaces
 * the shop's default), else the shop's default; either within the line's cap. Also says where it
 * came from, for the cart (`discountSource`).
 */
export function lineDefaultBp(
  policy: Pick<PharmacyPolicy, "defaultDiscountBp" | "companyMaxDiscountBp">,
  product: { maxDiscountBp?: number | null; companyId?: string | null },
  customerBp?: number | null,
): { bp: number; source: "default" | "customer" } {
  const own = customerBpOf(customerBp);
  const cap = lineCapBp(product, policy);
  return own !== null
    ? { bp: cappedBp(own, cap), source: "customer" }
    : { bp: cappedBp(policy.defaultDiscountBp, cap), source: "default" };
}

/**
 * The bill's "% ছাড়" button: the share for each line, only for lines that may take a discount,
 * each within its own cap (a line capped at 0 gets nothing).
 */
export const billPercentShares = (
  lines: ReadonlyArray<{ capBp: number | null }>,
  bp: number,
): number[] => lines.map((l) => cappedBp(bp, l.capBp));

/**
 * The customer's own share a phone's sale is judged by on the server (plan §8.4: "at op time").
 * The device sends the share it applied (`sent`; 0 for none). The customer as stored now is what
 * it was when the sale was made unless it was edited since (`updatedAt` after the sale): then the
 * device's word is the only record of what applied, and it is taken. Otherwise the stored share
 * wins (a device cannot talk its cap up). Null: none.
 */
export function customerBpAtSale(
  customer: { discountBp?: unknown; updatedAt?: unknown } | null | undefined,
  sent: number | null | undefined,
  saleAt: string,
): number | null {
  if (!customer) return null;
  const editedSince =
    typeof customer.updatedAt === "string" && customer.updatedAt > saleAt;
  if (editedSince && typeof sent === "number") return customerBpOf(sent);
  return customerBpOf(customer.discountBp);
}

/**
 * The share the cashier may give on their own: the most of their cap, the shop's default and the
 * customer's own share at the time of the sale (both policy, not the cashier's choice).
 */
export function allowedDiscountBp(limits: {
  cashierMaxDiscountBp: number;
  defaultDiscountBp: number;
  customerBp?: number | null;
}): number {
  return Math.max(
    clampBp(limits.cashierMaxDiscountBp),
    clampBp(limits.defaultDiscountBp),
    customerBpOf(limits.customerBp) ?? 0,
  );
}

/** A line as the cap reads it (per line unit; quantities milli-units). */
export interface CapLine {
  qty: number;
  listPrice: number;
  unitPrice: number;
  discount: number;
  /**
   * Policy share this line carries beyond the cashier's (a batch clearance, plan §8.4 Phase 4;
   * src/lib/clearance.ts lineClearanceBp): up to it the line's discount is not the cashier's.
   * Absent / 0: none (every line before Phase 4).
   */
  exemptBp?: number | null;
}

export interface CapResult {
  ok: boolean;
  /** What the bill gives off: Σ(line discount + price cut) + the bill discount. */
  given: number;
  /**
   * The most it may: divRound(Σ lineGross × allowed, 10000) + the number of lines, plus what each
   * clearance line gives above `allowed` itself, up to its policy share (divRound(lineGross ×
   * (exemptBp − allowed), 10000)).
   */
  limit: number;
  /** How far above (0 when within). */
  over: number;
}

/**
 * The cashier cap on a whole bill. Each line's gross is what it is listed at (list price × qty); a
 * price typed below the list price counts as discount. One poisha per line of slack absorbs each
 * line's own rounding of its share. A clearance line's share (`exemptBp`) is policy: what it gives
 * above `allowedBp` widens the limit by the same, so it never needs a PIN. Only what it really gives:
 * a clearance nobody applied is not room for a discount on another line.
 */
export function capCheck(
  lines: readonly CapLine[],
  billDiscount: number,
  allowedBp: number,
): CapResult {
  const allowed = clampBp(allowedBp);
  let gross = 0;
  let exempt = 0;
  let given = Math.max(0, billDiscount);
  for (const l of lines) {
    const lineGross = lineTotal(l.listPrice, l.qty);
    gross += lineGross;
    const lineGiven = Math.max(0, l.discount) + priceCut(l);
    given += lineGiven;
    const extra = clampBp(l.exemptBp ?? 0) - allowed;
    if (extra > 0)
      exempt += Math.min(
        Math.max(0, lineGiven - divRound(lineGross * allowed, 10_000)),
        divRound(lineGross * extra, 10_000),
      );
  }
  const limit = divRound(gross * allowed, 10_000) + exempt + lines.length;
  const over = Math.max(0, given - limit);
  return { ok: over === 0, given, limit, over };
}

/**
 * A line sold for less than it cost ("লসে বিক্রি", shown only to roles that see purchase prices):
 * what it comes to after its own discount is below its cost. A line whose cost is not known (0)
 * never is.
 */
export function belowCost(line: {
  qty: number;
  unitPrice: number;
  discount: number;
  unitCost: number;
}): boolean {
  if (!(line.unitCost > 0)) return false;
  return lineAmount(line) < lineTotal(line.unitCost, line.qty);
}

/** The margin of a price over a cost, in bp of the price (null: no price). */
export const marginBp = (price: number, cost: number): number | null =>
  price > 0 ? divRound((price - cost) * 10_000, price) : null;
