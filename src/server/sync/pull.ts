import type { Db } from "mongodb";
import { SYNC_COLLECTIONS, type SyncCollection } from "@/commands/definitions";
import { MIN_BATCH_APP_VERSION } from "@/lib/app-version";
import { stripRxPatient } from "@/lib/rx";
import type { PullChanges, PullResponse, WireDoc } from "@/schemas/sync";
import { toWire } from "../commands/master-data";
import { COL } from "./collections";
import type { StoreFlag } from "./txn";

export const DEFAULT_PULL_LIMIT = 500;

const emptyChanges = (): PullChanges =>
  Object.fromEntries(
    SYNC_COLLECTIONS.map((c) => [c, []]),
  ) as unknown as PullChanges;

/**
 * Collections only some shops have records in, and the sticky store flag that says a shop does
 * (set in the same transaction as its first record, never unset: see allocSeq). A shop without the
 * flag is not asked for them at all, so a grocery pull costs exactly what it did.
 */
const GATED: Partial<Record<SyncCollection, StoreFlag>> = {
  batches: "usesBatches",
  pharmacyProducts: "hasPharmacyData",
  // A sale with a prescription sets the flag in its own write (src/server/commands/sales.ts).
  rxRecords: "hasPharmacyData",
  // The short list: its first row sets the flag (src/server/commands/short-list.ts).
  shortList: "hasPharmacyData",
};

export interface PullOptions {
  /**
   * May the person on this device see patients (RX_PATIENT_PERMISSION)? Asked only when the page
   * holds prescriptions, so no other pull pays for finding out. Not given, or false: every
   * prescription goes out without its patient (src/lib/rx.ts stripRxPatient).
   */
  canSeePatients?: () => Promise<boolean>;
}

interface StoreHead {
  _id: string;
  syncSeq: number;
  staffVersion?: number;
  usesBatches?: boolean;
  hasPharmacyData?: boolean;
}

/** A shop with batches (or pharmacy data) needs an app that understands them. */
export const needsBatchApp = (
  store: Pick<StoreHead, "usesBatches" | "hasPharmacyData"> | null,
) => store?.usesBatches === true || store?.hasPharmacyData === true;

/** "1.2.10" against "1.2.9", part by part (the same rule as the push route's version check). */
function versionBefore(a: string, b: string): boolean {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0;
  }
  return false;
}

/** An app too old for a shop that uses batches: the routes answer 426 UPGRADE_REQUIRED. */
export class UpgradeRequiredError extends Error {
  constructor() {
    super("UPGRADE_REQUIRED");
  }
}

/** Refuses an app too old for a shop that uses batches (UpgradeRequiredError). */
export function checkBatchAppVersion(
  store: Pick<StoreHead, "usesBatches" | "hasPharmacyData"> | null,
  appVersion: string,
) {
  if (needsBatchApp(store) && versionBefore(appVersion, MIN_BATCH_APP_VERSION))
    throw new UpgradeRequiredError();
}

/**
 * Returns everything in the store that changed after `cursor`, oldest first, in pages.
 *
 * Reading the store's current counter first gives a stable upper bound: all sequence numbers up
 * to it are already committed (writers serialize on the counter), so no later-committing write
 * can appear below a cursor we hand out.
 *
 * `appVersion` (the `v` a device sends): a shop that uses batches is not sent to an app older than
 * MIN_BATCH_APP_VERSION, which would drop what it cannot read. Checked from the same store read.
 */
export async function handlePull(
  db: Db,
  storeId: string,
  cursor: number,
  limit = DEFAULT_PULL_LIMIT,
  appVersion?: string,
  options: PullOptions = {},
): Promise<PullResponse> {
  const serverTime = new Date().toISOString();
  const store = await db
    .collection<StoreHead>(COL.stores)
    .findOne({ _id: storeId });
  if (appVersion !== undefined) checkBatchAppVersion(store, appVersion);
  const upper = store?.syncSeq ?? 0;
  if (cursor >= upper)
    return {
      serverTime,
      cursor: Math.max(cursor, upper),
      hasMore: false,
      changes: emptyChanges(),
      staffVersion: store?.staffVersion ?? 0,
    };

  const found: Array<{ collection: SyncCollection; doc: WireDoc }> = [];
  for (const collection of SYNC_COLLECTIONS) {
    const flag = GATED[collection];
    if (flag && store?.[flag] !== true) continue;
    const docs = await db
      .collection(collection)
      .find({ storeId, syncSeq: { $gt: cursor, $lte: upper } })
      .sort({ syncSeq: 1 })
      .limit(limit + 1)
      .toArray();
    for (const raw of docs) {
      const doc = toWire(raw as never);
      // Settings are stored under "<storeId>:<key>" but travel under their plain key.
      if (collection === "settings")
        doc.id = String((raw as unknown as { key: string }).key);
      found.push({ collection, doc });
    }
  }
  found.sort((a, b) => a.doc.syncSeq - b.doc.syncSeq);

  const hasMore = found.length > limit;
  const page = hasMore ? found.slice(0, limit) : found;
  const changes = emptyChanges();
  for (const { collection, doc } of page) changes[collection].push(doc);
  // Prescriptions reach a device with their patient only for someone who may see patients.
  if (
    changes.rxRecords.length > 0 &&
    !(await options.canSeePatients?.().catch(() => false))
  )
    changes.rxRecords = changes.rxRecords.map(
      (doc) => stripRxPatient(doc as never) as unknown as WireDoc,
    );

  return {
    serverTime,
    cursor: hasMore ? (page.at(-1)?.doc.syncSeq ?? cursor) : upper,
    hasMore,
    changes,
    staffVersion: store?.staffVersion ?? 0,
  };
}
