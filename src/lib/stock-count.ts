/**
 * The full batch-wise stock count (plan §9.5, Phase 4; `stock.count`). A count is taken against
 * what the device knew at `asOfSyncSeq` and writes only the DIFFERENCE (counted − expected), so a
 * sale another device pushes meanwhile keeps its own effect too (§12 row 63). Pure, so the device,
 * online `prepare`, the server and the overlays agree. Quantities are milli BASE units.
 */

/** The device's last pull must be at most this old to start or save a count. */
export const COUNT_PULL_MAX_AGE_MS = 2 * 60 * 1000;
/** Devices that have not pushed for this long may still hold sales ("এই ডিভাইসগুলোর বিক্রি এখনো আসেনি"). */
export const COUNT_STALE_PUSH_MS = 30 * 60 * 1000;
/** A batch counted again within this long is flagged for review. */
export const RECOUNT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** What a count's movements say (`reason` and `refType`). */
export const COUNT_REASON = "count";

/** A count's movement for line `i` (type "correction", refType "count", refId the count's id). */
export const countMovementId = (countId: string, i: number) =>
  `${countId}:m${i}`;

export type CountBlock = "offline" | "outbox" | "stalePull";

/**
 * Why a count cannot be taken (or saved) right now, or null: it needs the server (online), nothing
 * of this device's still waiting to go (an empty outbox), and a pull less than 2 minutes old.
 */
export function countBlock(state: {
  online: boolean;
  pendingOps: number;
  /** Epoch ms of the last completed pull (0: never). */
  lastPullAt: number;
  nowMs: number;
}): CountBlock | null {
  if (!state.online) return "offline";
  if (state.pendingOps > 0) return "outbox";
  if (
    !(state.lastPullAt > 0) ||
    state.nowMs - state.lastPullAt > COUNT_PULL_MAX_AGE_MS
  )
    return "stalePull";
  return null;
}

/** A device the shop has, with the last time it pushed (epoch ms or ISO; null / 0: never). */
export interface CountDeviceFacts {
  deviceId: string;
  lastPushAt: number | string | null | undefined;
}

const msOf = (at: number | string | null | undefined): number => {
  if (typeof at === "number") return Number.isFinite(at) ? at : 0;
  if (typeof at === "string") {
    const ms = Date.parse(at);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
};

/**
 * The shop's other devices whose last push is older than 30 minutes (or that never pushed): their
 * sales may not have arrived yet. The counting device itself is left out. Oldest first.
 */
export function staleDevices<D extends CountDeviceFacts>(
  devices: readonly D[],
  nowMs: number,
  exceptDeviceId?: string,
): D[] {
  return devices
    .filter(
      (d) =>
        d.deviceId !== exceptDeviceId &&
        nowMs - msOf(d.lastPushAt) > COUNT_STALE_PUSH_MS,
    )
    .sort(
      (a, b) =>
        msOf(a.lastPushAt) - msOf(b.lastPushAt) ||
        (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0),
    );
}

/**
 * What a batch (or pool) held at `asOfSyncSeq`: what it holds now less every movement on it that
 * reached the server after that (syncSeq above it). Movements without a syncSeq (not yet on the
 * server) are not part of "now" on the server and are skipped.
 */
export function expectedAsOf(
  currentQty: number,
  movements: ReadonlyArray<{ qtyDelta: number; syncSeq?: number | null }>,
  asOfSyncSeq: number,
): number {
  let qty = currentQty;
  for (const m of movements)
    if (typeof m.syncSeq === "number" && m.syncSeq > asOfSyncSeq)
      qty -= m.qtyDelta;
  return qty;
}

/** One counted line (the `stock.count` line). */
export interface CountLineFacts {
  productId: string;
  batchId: string | null;
  /** What the records said at `asOfSyncSeq` (0 for a batch found on the shelf, unknown before). */
  expected: number;
  /** What is on the shelf (0: missing). */
  counted: number;
}

export interface CountDelta {
  /** The line's index (its movement is `${id}:m${index}`). */
  index: number;
  productId: string;
  batchId: string | null;
  /** The expected figure used: the server's own when it knows one, else the device's. */
  expected: number;
  counted: number;
  /** counted − expected; lines with 0 write no movement. */
  delta: number;
  /** The server worked out a different expected figure from the device's. */
  expectedMismatch: boolean;
}

/**
 * The movements a count writes: one per line whose count differs from what was expected. The
 * server passes `expectedOf` (expectedAsOf from its own records) and the device's figure is used
 * only where it gives none.
 */
export function countDeltas(
  lines: readonly CountLineFacts[],
  expectedOf?: (line: CountLineFacts, index: number) => number | undefined,
): CountDelta[] {
  const out: CountDelta[] = [];
  lines.forEach((l, index) => {
    const own = expectedOf?.(l, index);
    const expected = typeof own === "number" ? own : l.expected;
    const delta = Math.max(0, l.counted) - expected;
    if (delta === 0) return;
    out.push({
      index,
      productId: l.productId,
      batchId: l.batchId,
      expected,
      counted: Math.max(0, l.counted),
      delta,
      expectedMismatch: typeof own === "number" && own !== l.expected,
    });
  });
  return out;
}

/**
 * The batches (null: a product's pool, keyed `pool:${productId}`) this count names that were
 * counted by another count within 24 hours before `nowMs`: flagged for review, never refused.
 */
export function recountedKeys(
  lines: ReadonlyArray<{ productId: string; batchId: string | null }>,
  earlier: ReadonlyArray<{
    productId: string;
    batchId?: string | null;
    createdAt: string;
    /** The count it belonged to (its own lines are skipped). */
    refId?: string | null;
  }>,
  nowMs: number,
  countId?: string,
): string[] {
  const keyOf = (l: { productId: string; batchId?: string | null }) =>
    l.batchId ? l.batchId : `pool:${l.productId}`;
  const recent = new Set<string>();
  for (const e of earlier) {
    if (countId && e.refId === countId) continue;
    const at = Date.parse(e.createdAt);
    if (!Number.isFinite(at) || at > nowMs || nowMs - at > RECOUNT_WINDOW_MS)
      continue;
    recent.add(keyOf(e));
  }
  const out: string[] = [];
  for (const l of lines) {
    const key = keyOf(l);
    if (recent.has(key) && !out.includes(key)) out.push(key);
  }
  return out;
}

/** A shelf count typed in several levels (e.g. 8 strips + 3 tablets) as milli base units. */
export const countedBase = (
  parts: ReadonlyArray<{ qty: number; factor?: number | null }>,
) => parts.reduce((sum, p) => sum + Math.max(0, p.qty) * (p.factor ?? 1), 0);
