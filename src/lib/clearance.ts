import { addDays, daysLeft, isExpired, NEAR_EXPIRY_DAYS } from "./expiry";
import { divRound } from "./money";
import { lineTotal } from "./qty";

/**
 * Clearance discount (plan §8.4, Phase 4; §12 row 101): a manager sets a time-limited % on a
 * near-expiry batch (`batch.clearance`, via `batch.update`). Cashiers apply it without a PIN and it
 * counts as policy: the cashier cap does not count it (src/lib/discount-cap.ts capCheck `exemptBp`).
 * Shares are basis points (1000 = 10%), dates "YYYY-MM-DD" in the store's time zone.
 */

export interface BatchClearance {
  /** The share off, 1..10000 bp. */
  bp: number;
  /** The last day it applies (inclusive), store time zone. */
  until: string;
}

export const CLEARANCE_MAX_BP = 10_000;
/** The longest a clearance may run from the day it is set. */
export const CLEARANCE_MAX_DAYS = NEAR_EXPIRY_DAYS;

const validBp = (bp: unknown): bp is number =>
  typeof bp === "number" &&
  Number.isInteger(bp) &&
  bp > 0 &&
  bp <= CLEARANCE_MAX_BP;

/**
 * The clearance share a batch gives today: its `clearance.bp` while `today` ≤ `until` and the batch
 * has not expired (an expired batch never sells); else 0.
 */
export function clearanceBpOf(
  batch: { expiry: string; clearance?: BatchClearance | null },
  today: string,
): number {
  const c = batch.clearance;
  if (!c || !validBp(c.bp) || typeof c.until !== "string") return 0;
  if (today > c.until || isExpired(batch.expiry, today)) return 0;
  return c.bp;
}

/**
 * The clearance share a sale line may get: the lowest of its batches' (every unit of the line must
 * be clearance stock), 0 when any of it comes from the pool or a batch without a clearance.
 */
export function lineClearanceBp(
  parts:
    | ReadonlyArray<{ batchId: string | null; qty: number }>
    | null
    | undefined,
  batchesById: ReadonlyMap<
    string,
    { expiry: string; clearance?: BatchClearance | null }
  >,
  today: string,
): number {
  const used = (parts ?? []).filter((p) => p.qty > 0);
  if (used.length === 0) return 0;
  let bp = CLEARANCE_MAX_BP;
  for (const p of used) {
    const batch = p.batchId ? batchesById.get(p.batchId) : undefined;
    const own = batch ? clearanceBpOf(batch, today) : 0;
    if (own <= 0) return 0;
    bp = Math.min(bp, own);
  }
  return bp;
}

export type ClearanceProblem =
  | "invalidNumber"
  | "expired"
  | "notNearExpiry"
  | "untilPast"
  | "untilAfterExpiry"
  | "tooLong";

/**
 * What is wrong with a clearance a manager sets on a batch today, or null: a whole 1..10000 bp, on
 * a batch that has not expired and expires within 90 days, running from today to no later than the
 * expiry (and at most 90 days). Clearing it (null) is always allowed.
 */
export function clearanceProblem(
  clearance: BatchClearance | null,
  batch: { expiry: string },
  today: string,
): ClearanceProblem | null {
  if (clearance === null) return null;
  if (!validBp(clearance.bp)) return "invalidNumber";
  if (isExpired(batch.expiry, today)) return "expired";
  if (daysLeft(batch.expiry, today) > NEAR_EXPIRY_DAYS) return "notNearExpiry";
  if (clearance.until < today) return "untilPast";
  if (clearance.until > batch.expiry) return "untilAfterExpiry";
  if (clearance.until > addDays(today, CLEARANCE_MAX_DAYS)) return "tooLong";
  return null;
}

/** The discount (poisha) a clearance share gives on a line listed at `listPrice` for `qty` milli units. */
export const clearanceDiscount = (
  line: { listPrice: number; qty: number },
  bp: number,
) => divRound(lineTotal(line.listPrice, line.qty) * Math.max(0, bp), 10_000);
