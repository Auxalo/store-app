import { batchKey } from "./batches";

/**
 * Checks at purchase entry and batch maintenance (plan §7.4, §9.6, Phase 3): "did you mean" on a
 * typed batch no., and who may raise a batch's printed MRP. Pure: the purchase grid, the batch
 * screen, the device handler and the server all use the same rules.
 */

// ---------------------------------------------------------------------------------------------
// Batch no. "did you mean"

/** The most edits apart a typed batch no. and an existing one may be to be suggested. */
export const BATCH_SUGGEST_MAX_DISTANCE = 2;
/** At most this many suggestions. */
export const BATCH_SUGGEST_LIMIT = 3;

/**
 * Edit distance between two strings (insert, delete, replace, or swap two neighbours: each 1), or
 * `max + 1` as soon as it is known to be more than `max`.
 */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = b.length;
  let prev2: number[] = [];
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d = Math.min(d, prev2[j - 2] + 1);
      row.push(d);
      if (d < rowMin) rowMin = d;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[n];
}

export interface BatchSuggestion<B> {
  batch: B;
  distance: number;
}

/**
 * "আপনি কি ... বোঝাতে চেয়েছেন?": this product's batches whose key (src/lib/batches.ts batchKey) is
 * close to the typed batch no. but not the same, nearest first. Short keys allow fewer edits (one
 * edit on a key of 3 or fewer characters), so "A1" does not suggest every two-character batch.
 * Nothing when the typed key matches a batch exactly (that batch is simply used) or is empty.
 */
export function batchNoSuggestions<B extends { batchKey: string }>(
  typed: string,
  batches: readonly B[],
  limit = BATCH_SUGGEST_LIMIT,
): Array<BatchSuggestion<B>> {
  const key = batchKey(typed);
  if (!key) return [];
  if (batches.some((b) => b.batchKey === key)) return [];
  const max = key.length <= 3 ? 1 : BATCH_SUGGEST_MAX_DISTANCE;
  const seen = new Set<string>();
  const out: Array<BatchSuggestion<B>> = [];
  for (const batch of batches) {
    if (!batch.batchKey || seen.has(batch.batchKey)) continue;
    const distance = editDistance(key, batch.batchKey, max);
    if (distance > max) continue;
    seen.add(batch.batchKey);
    out.push({ batch, distance });
  }
  return out
    .sort(
      (a, b) =>
        a.distance - b.distance ||
        (a.batch.batchKey < b.batch.batchKey ? -1 : 1),
    )
    .slice(0, limit);
}

// ---------------------------------------------------------------------------------------------
// Raising a batch's MRP (plan §9.6)

/** How long after the purchase that created a batch a manager may still raise its MRP. */
export const MRP_FIX_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How late (by the server's own clock) a manager's fix may still arrive after that 24 h: a phone
 * that made the fix in time but was offline for a while. The device dates both the purchase and
 * the fix, and an offline operation keeps a past date, so without this a phone set back in time
 * could raise an MRP weeks later.
 */
export const MRP_FIX_SYNC_GRACE_MS = 6 * 60 * 60 * 1000;

/**
 * - `ok`: allowed.
 * - `reasonRequired`: a manager's fix within 24 h, but no reason was given.
 * - `ownerOnly`: only the owner may (no creating purchase known, or more than 24 h since it).
 */
export type MrpRaiseVerdict = "ok" | "reasonRequired" | "ownerOnly";

/**
 * Who may raise a batch's printed MRP: the owner (settings.manage) always; a manager (stock.adjust)
 * only within 24 h of the purchase that created the batch (fixing a typo while the owner is away),
 * and only with a reason. `purchaseCreatedAt` is the creating purchase's `createdAt` (ISO), as the
 * deciding side has it (the server reads its own purchase record); null when the batch did not come
 * from a purchase. A clock slightly behind the purchase (another device) counts as within.
 * `serverNow` (the server only): its own clock, which must also be within the 24 h plus
 * MRP_FIX_SYNC_GRACE_MS of the purchase, since both other times come from devices.
 */
export function mrpRaiseVerdict(input: {
  /** settings.manage */
  isOwner: boolean;
  /** stock.adjust */
  isManager: boolean;
  purchaseCreatedAt: string | null | undefined;
  now: string;
  /** The server's own clock (ISO), on the server only. */
  serverNow?: string;
  reason?: string | null;
}): MrpRaiseVerdict {
  if (input.isOwner) return "ok";
  if (!input.isManager || !input.purchaseCreatedAt) return "ownerOnly";
  const purchasedAt = Date.parse(input.purchaseCreatedAt);
  const since = Date.parse(input.now) - purchasedAt;
  if (!Number.isFinite(since) || since > MRP_FIX_WINDOW_MS) return "ownerOnly";
  if (input.serverNow !== undefined) {
    const late = Date.parse(input.serverNow) - purchasedAt;
    if (
      !Number.isFinite(late) ||
      late > MRP_FIX_WINDOW_MS + MRP_FIX_SYNC_GRACE_MS
    )
      return "ownerOnly";
  }
  return (input.reason ?? "").trim() ? "ok" : "reasonRequired";
}
