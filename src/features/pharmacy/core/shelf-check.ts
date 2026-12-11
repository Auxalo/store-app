/**
 * The weekly expiry check (plan §9.5): the shelf is counted batch by batch for one medicine, and
 * what was counted is compared with what the app says each batch holds.
 *   - The total is right but the batches are not (strips of one batch were put back in another's
 *     box): the stock is moved between the batches, nothing is gained or lost.
 *   - The total is wrong: each batch that differs is corrected (a correction adjustment).
 * Pure, so it can be tested and both modes do the same.
 */

import { addDays, NEAR_EXPIRY_DAYS } from "@/lib/expiry";

export interface ShelfBatch {
  id: string;
  /** What the app says it holds (milli base units). */
  qty: number;
}

export type ShelfFix =
  | { kind: "transfer"; fromBatchId: string; toBatchId: string; qty: number }
  | { kind: "adjust"; batchId: string; qtyDelta: number };

/**
 * What to record so the batches hold what was counted. `counted` has the counted quantity of each
 * batch (milli base units); a batch not counted is left as it is.
 */
export function shelfFixes(
  batches: readonly ShelfBatch[],
  counted: ReadonlyMap<string, number>,
): ShelfFix[] {
  const diffs = batches
    .filter((b) => counted.has(b.id))
    .map((b) => ({ id: b.id, diff: (counted.get(b.id) ?? 0) - b.qty }))
    .filter((d) => d.diff !== 0);
  if (diffs.length === 0) return [];
  const total = diffs.reduce((sum, d) => sum + d.diff, 0);
  if (total !== 0)
    return diffs.map((d) => ({
      kind: "adjust",
      batchId: d.id,
      qtyDelta: d.diff,
    }));

  // Same total: move from the batches that hold too much to those that hold too little.
  const over = diffs
    .filter((d) => d.diff < 0)
    .map((d) => ({ id: d.id, left: -d.diff }));
  const under = diffs
    .filter((d) => d.diff > 0)
    .map((d) => ({ id: d.id, left: d.diff }));
  const fixes: ShelfFix[] = [];
  let i = 0;
  let j = 0;
  while (i < over.length && j < under.length) {
    const qty = Math.min(over[i].left, under[j].left);
    fixes.push({
      kind: "transfer",
      fromBatchId: over[i].id,
      toBatchId: under[j].id,
      qty,
    });
    over[i].left -= qty;
    under[j].left -= qty;
    if (over[i].left === 0) i++;
    if (under[j].left === 0) j++;
  }
  return fixes;
}

/**
 * The batches of one medicine to count: every one that holds stock (or owes it), whatever its
 * expiry, and those expiring soon even when the app thinks they are empty. The app's first-expiry-
 * first booking drifts from the shelf (strips of a later batch sold, the earlier one booked), and a
 * near batch the app has at 0 is exactly what the check must find; counting the later batches with
 * it turns a matching total into a move between them, never stock made from nothing.
 */
export function shelfBatches<
  T extends ShelfBatch & { expiry: string; status: string },
>(batches: readonly T[], today: string): T[] {
  const soon = addDays(today, NEAR_EXPIRY_DAYS);
  return batches
    .filter(
      (b) =>
        b.status !== "merged" &&
        (b.qty !== 0 || (b.expiry >= today && b.expiry <= soon)),
    )
    .sort(
      (a, b) => a.expiry.localeCompare(b.expiry) || a.id.localeCompare(b.id),
    );
}
