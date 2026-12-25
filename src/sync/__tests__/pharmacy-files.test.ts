import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPharmacyFilesForTests } from "@/auth/pharmacy-files";
import { getLocalDb } from "@/db/local/db";
import { getMeta } from "@/db/local/meta";
import { BUSINESS_TYPE_SETTING_KEY } from "@/lib/business-type";
import { PRECACHE_PHARMACY_MESSAGE } from "@/lib/pharmacy-precache";

/**
 * A shop that became a pharmacy on another device: the sync that brings its `store.businessType`
 * asks the service worker for the pharmacy screens (plan §3.6). A grocery's never does.
 */

let posted: unknown[] = [];
let settings: Array<Record<string, unknown>> = [];

const setting = (value: string) => ({
  id: BUSINESS_TYPE_SETTING_KEY,
  key: BUSINESS_TYPE_SETTING_KEY,
  value,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  updatedBy: "u1",
  deviceId: "d1",
  deletedAt: null,
});

beforeEach(async () => {
  posted = [];
  resetPharmacyFilesForTests();
  const db = getLocalDb();
  await db.transaction("rw", db.tables, () =>
    Promise.all(db.tables.map((table) => table.clear())),
  );
  const worker = {
    state: "activated",
    postMessage: (m: unknown) => posted.push(m),
  };
  vi.stubGlobal("navigator", {
    onLine: true,
    serviceWorker: Object.assign(new EventTarget(), {
      controller: worker,
      ready: Promise.resolve(
        Object.assign(new EventTarget(), { active: worker }),
      ),
    }),
  });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { visibilityState: "visible" }),
  );
  vi.stubGlobal("fetch", async (input: string) => {
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status });
    if (input.startsWith("/api/devices/register"))
      return json(200, { code: "A" });
    if (input.startsWith("/api/sync/pull"))
      return json(200, {
        cursor: 1,
        hasMore: false,
        serverTime: new Date().toISOString(),
        changes: { settings },
      });
    return json(404, {});
  });
});
afterEach(() => vi.unstubAllGlobals());

async function syncedOnce() {
  const { startSyncManager } = await import("../manager");
  const stop = startSyncManager({ storeId: "s1" });
  await vi.waitFor(
    async () => expect(await getMeta(getLocalDb(), "lastSyncAt")).toBeDefined(),
    { timeout: 5_000 },
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  stop();
}

describe("the kind of shop arriving by sync", () => {
  it("pharmacy: the pharmacy screens are asked for", async () => {
    settings = [{ ...setting("pharmacy"), version: 1 }];
    await syncedOnce();
    expect(posted).toEqual([PRECACHE_PHARMACY_MESSAGE]);
  });

  it("grocery, or not said: nothing is", async () => {
    settings = [{ ...setting("retail"), version: 1 }];
    await syncedOnce();
    settings = [];
    await syncedOnce();
    expect(posted).toEqual([]);
  });
});
