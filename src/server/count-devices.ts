import type { Db } from "mongodb";
import { RECOUNT_WINDOW_MS, staleDevices } from "@/lib/stock-count";
import {
  type CountFlag,
  STOCK_COUNTS,
  type StoredCount,
} from "./commands/stock-count";
import { COL } from "./sync/collections";

/**
 * What a person about to count the shelf should know (plan §9.5, §12 row 63): the shop's devices
 * whose last push is over 30 minutes old ("এই ডিভাইসগুলোর বিক্রি এখনো আসেনি"), what was already
 * counted in the last 24 hours, and the latest counts with what was flagged in them. Every query
 * names the shop.
 */

/** A device that may still hold sales the server has not seen. */
export interface StaleDevice {
  deviceId: string;
  code: string;
  name: string;
  /** ISO; null: nothing it sent is known (never, or over 45 days ago). */
  lastPushAt: string | null;
  lastSeenAt: string;
}

/** A batch (or a product's pool, `batchId` null) counted within 24 hours. */
export interface RecentlyCounted {
  productId: string;
  batchId: string | null;
  at: string;
  by: string;
}

export interface CountSummary {
  id: string;
  at: string;
  by: string;
  scope: string;
  note: string;
  lines: number;
  changed: number;
  flags: CountFlag[];
}

export interface CountInfo {
  /**
   * The shop's change number, read before anything else here: a count made in online mode sends it
   * as `asOfSyncSeq`, with figures loaded after this answer (one that moved in between is refused
   * with COUNT_STALE_PULL, never counted wrong). A device uses its own cursor.
   */
  asOfSyncSeq: number;
  devices: StaleDevice[];
  recentlyCounted: RecentlyCounted[];
  counts: CountSummary[];
}

/** How many past counts are listed. */
const COUNTS_LIMIT = 20;

export async function countInfo(
  db: Db,
  storeId: string,
  /** The device asking: its own outbox is checked on it, so it is not listed. */
  exceptDeviceId?: string,
  nowMs = Date.now(),
): Promise<CountInfo> {
  const store = await db
    .collection<{ _id: string; syncSeq?: number }>(COL.stores)
    .findOne({ _id: storeId }, { projection: { syncSeq: 1 } });
  const since = new Date(nowMs - RECOUNT_WINDOW_MS).toISOString();
  const [devices, pushes, recent, latest] = await Promise.all([
    db
      .collection<{
        _id: string;
        code: string;
        name: string;
        lastSeenAt: Date;
        revokedAt?: Date | null;
      }>(COL.devices)
      .find(
        { storeId, revokedAt: null },
        { projection: { code: 1, name: 1, lastSeenAt: 1 } },
      )
      .toArray(),
    db
      .collection(COL.appliedOps)
      .aggregate<{ _id: string | null; at: Date }>([
        { $match: { storeId, deviceId: { $type: "string" } } },
        { $group: { _id: "$deviceId", at: { $max: "$appliedAt" } } },
      ])
      .toArray(),
    db
      .collection<StoredCount>(STOCK_COUNTS)
      .find(
        { storeId, createdAt: { $gte: since } },
        {
          projection: {
            createdAt: 1,
            createdBy: 1,
            "lines.productId": 1,
            "lines.batchId": 1,
          },
        },
      )
      .sort({ createdAt: 1 })
      .toArray(),
    db
      .collection<StoredCount>(STOCK_COUNTS)
      .find({ storeId })
      .sort({ createdAt: -1 })
      .limit(COUNTS_LIMIT)
      .toArray(),
  ]);

  const pushedAt = new Map(pushes.map((p) => [p._id, p.at.toISOString()]));
  const stale = staleDevices(
    devices.map((d) => ({
      deviceId: d._id,
      code: d.code,
      name: d.name,
      lastPushAt: pushedAt.get(d._id) ?? null,
      lastSeenAt: d.lastSeenAt.toISOString(),
    })),
    nowMs,
    exceptDeviceId,
  );
  // The latest count of each one.
  const counted = new Map<string, RecentlyCounted>();
  for (const c of recent)
    for (const l of c.lines)
      counted.set(l.batchId ?? `pool:${l.productId}`, {
        productId: l.productId,
        batchId: l.batchId,
        at: c.createdAt,
        by: c.createdBy,
      });
  return {
    asOfSyncSeq: Number(store?.syncSeq ?? 0),
    devices: stale,
    recentlyCounted: [...counted.values()],
    counts: latest.map((c) => ({
      id: c._id,
      at: c.createdAt,
      by: c.createdBy,
      scope: c.scope,
      note: c.note,
      lines: c.lines.length,
      changed: c.lines.filter((l) => l.delta !== 0).length,
      flags: c.flags,
    })),
  };
}
