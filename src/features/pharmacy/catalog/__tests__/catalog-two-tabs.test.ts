import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "@/lib/ids";
import {
  CATALOG_META,
  CatalogDB,
  readCatalogState,
  readStagingState,
} from "../db";
import {
  type CatalogSyncDeps,
  oneTabAtATime,
  resetCatalogSyncForTests,
  syncCatalog,
} from "../sync";
import {
  buildSnapshot,
  deltaBetween,
  item,
  KNOWN_ITEMS,
  type Snapshot,
  serve,
  syntheticItems,
} from "./fixtures";

/**
 * Two tabs updating the catalog at the same moment (one device database). They normally take turns;
 * these runs do not, as where the browser has no locks: whatever the order, the live catalog is a
 * whole one, never the chunks one of them happened to stage last.
 */

const FEXO = item("i-new", "Fexo", "120 mg", "tab", "co-sq", []);
const ITEMS = [...KNOWN_ITEMS, ...syntheticItems(400)];
const v1 = buildSnapshot(1, ITEMS, 100);
const v2 = buildSnapshot(2, [...ITEMS, FEXO], 100);

function tab(
  db: CatalogDB,
  snapshot: Snapshot,
  extra: Partial<CatalogSyncDeps> & { delta?: (since: number) => unknown } = {},
) {
  const { delta, ...rest } = extra;
  const served = serve(() => snapshot, { delta });
  const d: Partial<CatalogSyncDeps> = {
    db,
    fetch: served.fetch,
    referencedIds: async () => [],
    idle: async () => {},
    env: () => ({ saveData: false }),
    report: () => {},
    ...rest,
  };
  return { d, chunks: () => served.asked.filter((u) => u.includes("/chunk/")) };
}

async function expectWhole(db: CatalogDB, snapshot: Snapshot, items: number) {
  expect(await db.items.count()).toBe(items);
  const rows = (t: string) =>
    snapshot.lines.filter((l) => JSON.parse(l).t === t).length;
  expect(await db.forms.count()).toBe(rows("form"));
  expect(await db.companies.count()).toBe(rows("company"));
  expect(await db.generics.count()).toBe(rows("generic"));
  expect(await readCatalogState(db)).toMatchObject({
    version: snapshot.manifest.version,
    items,
  });
}

afterEach(() => {
  resetCatalogSyncForTests();
  vi.unstubAllGlobals();
});

describe("two tabs downloading the catalog at once", () => {
  it("both download it for the first time: they share the work, and it is whole", async () => {
    const db = new CatalogDB(`catalog-${newId()}`);
    const results = await Promise.all([
      syncCatalog({}, tab(db, v1).d),
      syncCatalog({}, tab(db, v1).d),
    ]);
    for (const r of results)
      expect(["updated", "upToDate"]).toContain(r.status);
    await expectWhole(db, v1, ITEMS.length);
    expect(await readStagingState(db)).toBeNull();
  });

  it("one swaps it in while the other is on its last chunks", async () => {
    const db = new CatalogDB(`catalog-${newId()}`);
    let idles = 0;
    const slow = tab(db, v1, {
      idle: async () => {
        if (++idles === 4) await syncCatalog({}, tab(db, v1).d);
      },
    });
    expect(await syncCatalog({}, slow.d)).toEqual({
      status: "upToDate",
      version: 1,
    });
    await expectWhole(db, v1, ITEMS.length);
  });

  it("a delta in one throws away what the other has staged", async () => {
    const db = new CatalogDB(`catalog-${newId()}`);
    await syncCatalog({}, tab(db, v1).d);
    let idles = 0;
    // This tab's delta request fails, so it downloads the whole snapshot.
    const full = tab(db, v2, {
      delta: () => new Response("", { status: 500 }),
      idle: async () => {
        if (++idles === 4)
          expect(
            await syncCatalog(
              { force: true },
              tab(db, v2, { delta: deltaBetween([v1, v2]) }).d,
            ),
          ).toMatchObject({ status: "updated", version: 2 });
      },
    });
    expect(await syncCatalog({ force: true }, full.d)).toEqual({
      status: "upToDate",
      version: 2,
    });
    await expectWhole(db, v2, ITEMS.length + 1);
  });

  it("starts over when the staging is gone and the catalog is still the old one", async () => {
    const db = new CatalogDB(`catalog-${newId()}`);
    let idles = 0;
    const t = tab(db, v1, {
      idle: async () => {
        if (++idles === 4) {
          await db.stageItems.clear();
          await db.meta.delete(CATALOG_META.staging);
        }
      },
    });
    expect(await syncCatalog({}, t.d)).toMatchObject({ status: "updated" });
    expect(t.chunks().length).toBeGreaterThan(v1.manifest.chunks.length);
    await expectWhole(db, v1, ITEMS.length);
  });
});

describe("a catalog an older app left half", () => {
  const counted = (snapshot: Snapshot, items: number): Snapshot => ({
    ...snapshot,
    manifest: {
      ...snapshot.manifest,
      counts: { items, companies: 4, generics: 5 },
    },
  });
  /** As the old race left it: the first chunks' rows (forms, companies...) missing. */
  async function half() {
    const db = new CatalogDB(`catalog-${newId()}`);
    await syncCatalog({}, tab(db, v1).d);
    const { whole: _whole, ...state } = (await readCatalogState(db)) ?? {};
    await db.items.limit(200).delete();
    await db.forms.clear();
    await db.meta.put({
      key: CATALOG_META.state,
      value: { ...state, items: ITEMS.length - 200, forms: 0 },
    });
    return db;
  }

  it("is downloaded again: at the same version, and instead of a delta", async () => {
    const same = await half();
    expect(
      await syncCatalog(
        { force: true },
        tab(same, counted(v1, ITEMS.length)).d,
      ),
    ).toMatchObject({ status: "updated", version: 1 });
    await expectWhole(same, v1, ITEMS.length);

    const behind = await half();
    const t = tab(behind, counted(v2, ITEMS.length + 1), {
      delta: deltaBetween([v1, v2]),
    });
    await syncCatalog({ force: true }, t.d);
    expect(t.chunks()).toHaveLength(v2.manifest.chunks.length);
    await expectWhole(behind, v2, ITEMS.length + 1);
  });

  it("only once: a whole download that still counts differently is not repeated", async () => {
    const db = await half();
    const odd = counted(v1, ITEMS.length + 50);
    await syncCatalog({ force: true }, tab(db, odd).d);
    const again = tab(db, odd);
    expect(await syncCatalog({ force: true }, again.d)).toEqual({
      status: "upToDate",
      version: 1,
    });
    expect(again.chunks()).toEqual([]);
  });
});

describe("taking turns", () => {
  /** The browser's locks, as far as one name goes. */
  function fakeLocks() {
    let last: Promise<unknown> = Promise.resolve();
    return {
      request: (
        _name: string,
        { signal }: { signal: AbortSignal },
        run: () => Promise<unknown>,
      ) => {
        const granted = last.then(
          () => undefined,
          () => undefined,
        );
        const mine = Promise.race([
          granted,
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          ),
        ]).then(run);
        last = Promise.allSettled([granted, mine]);
        return mine;
      },
    };
  }

  it("one run at a time over the tabs", async () => {
    vi.stubGlobal("navigator", { locks: fakeLocks() });
    const log: string[] = [];
    const run = (name: string) => async () => {
      log.push(`${name} starts`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      log.push(`${name} ends`);
      return name;
    };
    expect(
      await Promise.all([oneTabAtATime(run("a")), oneTabAtATime(run("b"))]),
    ).toEqual(["a", "b"]);
    expect(log).toEqual(["a starts", "a ends", "b starts", "b ends"]);
  });

  it("does not wait for ever for a tab that is stuck, and works without locks", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("navigator", { locks: fakeLocks() });
      void oneTabAtATime(() => new Promise(() => {}));
      const second = oneTabAtATime(async () => "went on");
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(await second).toBe("went on");
    } finally {
      vi.useRealTimers();
    }
    vi.stubGlobal("navigator", {});
    expect(await oneTabAtATime(async () => 1)).toBe(1);
  });
});
