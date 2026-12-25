import { ConflictError } from "@/commands/errors";
import { refusalCode } from "@/components/returns/void-reason";
import { getLocalDb, type StoreDB } from "@/db/local/db";
import { getMeta } from "@/db/local/meta";
import { syncNow } from "@/sync/manager";
import { useSyncStore } from "@/sync/store";
import {
  type CountKeep,
  type CountScope,
  type CountSheet,
  localCountSheet,
  onlineCountSheet,
} from "./stock-count";

/** How long a sync under way (here or in another tab) is waited for. */
const TRIES = 20;
const WAIT_MS = 500;

interface FreshDeps {
  db: StoreDB;
  sync: () => Promise<void>;
  /** Whether the last sync failed (nobody to wait for). */
  failed: () => boolean;
  wait: (ms: number) => Promise<void>;
}

const browser = (): FreshDeps => ({
  db: getLocalDb(),
  sync: syncNow,
  failed: () => useSyncStore.getState().problem !== null,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * The count sheet as the shop's records are now (plan §9.5). On a device that keeps its own copy:
 * after a download that began after this was asked, so the figures and the position they are as of
 * belong together, and what other counters have sent by now is in them. Refuses with
 * CONFLICT:COUNT_OFFLINE when the server cannot be reached.
 */
export async function freshLocalSheet(
  scope: CountScope,
  keep?: CountKeep,
  deps: FreshDeps = browser(),
): Promise<CountSheet> {
  const askedAt = Date.now();
  let problem: unknown = new ConflictError("COUNT_STALE_PULL");
  for (let i = 0; i < TRIES; i++) {
    if (i > 0) await deps.wait(WAIT_MS);
    await deps.sync();
    if (((await getMeta(deps.db, "lastPullAt")) ?? 0) >= askedAt) {
      try {
        return await localCountSheet(deps.db, scope, { keep });
      } catch (error) {
        // Something was sold here in the meantime: once more.
        if (!refusalCode(error).startsWith("COUNT_")) throw error;
        problem = error;
      }
    } else if (deps.failed()) throw new ConflictError("COUNT_OFFLINE");
  }
  throw problem;
}

export const freshCountSheet = (
  mode: "online" | "offline",
  scope: CountScope,
  keep?: CountKeep,
): Promise<CountSheet> =>
  mode === "online"
    ? onlineCountSheet(scope, { keep })
    : freshLocalSheet(scope, keep);
