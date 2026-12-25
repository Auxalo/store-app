import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { StoreDB } from "@/db/local/db";
import { clearShopData } from "@/db/local/wipe";
import { CATALOG_DB_NAME } from "@/lib/catalog";
import { newId } from "@/lib/ids";
import { CatalogDB, readCatalogState, readStagingState } from "../db";
import { catalogFactsFor, counterRuleOf, salePhSnapshot } from "../facts";
import type { CatalogProgress } from "../progress";
import { catalogItem, searchCatalog } from "../search";
import {
  CATALOG_CHECK_EVERY_MS,
  type CatalogSyncDeps,
  NO_CATALOG,
  resetCatalogSyncForTests,
  syncCatalog,
} from "../sync";
import {
  buildSnapshot,
  item,
  KNOWN_ITEMS,
  type Snapshot,
  serve,
} from "./fixtures";

/**
 * The catalog on the device (spec Phase 1C §2): download, sha256 check, resume after an interrupted
 * chunk, an atomic swap (search never sees half a catalog), Data Saver, storage, the retired rows a
 * shop still points at, and search ranking.
 */

const fresh = () => new CatalogDB(`catalog-${newId()}`);

function deps(
  db: CatalogDB,
  snapshot: () => Snapshot,
  extra: Partial<CatalogSyncDeps> & { failAt?: Set<string> } = {},
) {
  const { failAt, ...rest } = extra;
  const served = serve(snapshot, { failAt });
  const reports: Array<Partial<CatalogProgress>> = [];
  let clock = Date.parse("2026-12-11T10:00:00Z");
  const d: Partial<CatalogSyncDeps> = {
    db,
    fetch: served.fetch,
    referencedIds: async () => [],
    idle: async () => {},
    now: () => clock,
    env: () => ({ saveData: false }),
    report: (changes) => reports.push(changes),
    ...rest,
  };
  return {
    d,
    asked: served.asked,
    reports,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

afterEach(() => resetCatalogSyncForTests());

describe("downloading the catalog", () => {
  it("downloads every chunk, checks it, and swaps it in", async () => {
    const db = fresh();
    const snap = buildSnapshot(3, KNOWN_ITEMS, 20);
    expect(snap.manifest.chunks.length).toBeGreaterThan(2);
    const t = deps(db, () => snap);
    const result = await syncCatalog({}, t.d);
    expect(result).toEqual({
      status: "updated",
      version: 3,
      items: KNOWN_ITEMS.length,
    });
    expect(await db.items.count()).toBe(KNOWN_ITEMS.length);
    expect(await db.forms.count()).toBeGreaterThan(40);
    expect(await db.companies.count()).toBe(4);
    expect(await db.stageItems.count()).toBe(0);
    expect(await readStagingState(db)).toBeNull();
    expect(await readCatalogState(db)).toMatchObject({
      version: 3,
      items: KNOWN_ITEMS.length,
    });
    expect(t.reports.at(-1)).toMatchObject({ status: "ready", version: 3 });
    // A row keeps its `t` out and its tokens in.
    const napa = await db.items.get("i-napa");
    expect(napa).toMatchObject({ brand: "Napa", status: "active" });
    expect(napa).not.toHaveProperty("t");
  });

  it("asks the manifest at most twice a day, and downloads nothing when the version is the same", async () => {
    const db = fresh();
    const snap = buildSnapshot(1, KNOWN_ITEMS);
    const t = deps(db, () => snap);
    await syncCatalog({}, t.d);
    const before = t.asked.length;
    expect(await syncCatalog({}, t.d)).toEqual({ status: "skipped" });
    expect(t.asked.length).toBe(before);
    t.advance(CATALOG_CHECK_EVERY_MS + 1);
    expect(await syncCatalog({}, t.d)).toEqual({
      status: "upToDate",
      version: 1,
    });
    expect(t.asked.slice(before)).toEqual(["/api/catalog/manifest"]);
    // "Update now" asks at once.
    expect(await syncCatalog({ force: true }, t.d)).toEqual({
      status: "upToDate",
      version: 1,
    });
  });

  it("refuses a chunk whose sha256 does not match, and keeps the old catalog", async () => {
    const db = fresh();
    const v1 = buildSnapshot(1, KNOWN_ITEMS);
    await syncCatalog({}, deps(db, () => v1).d);
    const v2 = buildSnapshot(2, KNOWN_ITEMS.slice(0, 3), 20);
    const bad = {
      ...v2,
      manifest: {
        ...v2.manifest,
        chunks: v2.manifest.chunks.map((c, i) =>
          i === 1 ? { ...c, sha256: "0".repeat(64) } : c,
        ),
      },
    };
    const result = await syncCatalog({ force: true }, deps(db, () => bad).d);
    expect(result).toEqual({ status: "error", error: "BAD_CHUNK" });
    expect((await readCatalogState(db))?.version).toBe(1);
    expect(await db.items.count()).toBe(KNOWN_ITEMS.length);
    expect((await readStagingState(db))?.lastChunk).toBe(0);
  });

  it("resumes after an interrupted chunk, without downloading the finished ones again", async () => {
    const db = fresh();
    const snap = buildSnapshot(5, KNOWN_ITEMS, 20);
    const third = snap.manifest.chunks[2].url;
    const first = deps(db, () => snap, { failAt: new Set([third]) });
    expect(await syncCatalog({}, first.d)).toEqual({
      status: "error",
      error: "OFFLINE",
    });
    expect(await readStagingState(db)).toMatchObject({
      version: 5,
      lastChunk: 1,
    });
    // Nothing live yet: search is empty, never half a catalog.
    expect(await db.items.count()).toBe(0);

    const second = deps(db, () => snap);
    expect(await syncCatalog({}, second.d)).toMatchObject({
      status: "updated",
      version: 5,
    });
    const chunksAsked = second.asked.filter((u) => u.includes("/chunk/"));
    expect(chunksAsked[0]).toBe(third);
    expect(chunksAsked).not.toContain(snap.manifest.chunks[0].url);
    expect(await db.items.count()).toBe(KNOWN_ITEMS.length);
  });

  it("throws away a half download of an older version", async () => {
    const db = fresh();
    const v5 = buildSnapshot(5, KNOWN_ITEMS, 20);
    await syncCatalog(
      {},
      deps(db, () => v5, { failAt: new Set([v5.manifest.chunks[2].url]) }).d,
    );
    const v6 = buildSnapshot(6, KNOWN_ITEMS.slice(0, 4), 20);
    const t = deps(db, () => v6);
    expect(await syncCatalog({}, t.d)).toMatchObject({
      status: "updated",
      version: 6,
      items: 4,
    });
    expect(t.asked.filter((u) => u.includes("/chunk/5/"))).toEqual([]);
    expect(await db.items.count()).toBe(4);
  });

  it("keeps the old catalog searchable while the new one downloads, then swaps it in one go", async () => {
    const db = fresh();
    await syncCatalog({}, deps(db, () => buildSnapshot(1, KNOWN_ITEMS)).d);
    const v2 = buildSnapshot(
      2,
      [...KNOWN_ITEMS, item("i-new", "Fexo", "120 mg", "tab", "co-sq", [])],
      20,
    );
    const seen: number[] = [];
    const t = deps(db, () => v2, {
      // Search between chunks: always the whole old catalog.
      idle: async () => {
        seen.push((await searchCatalog(db, "napa")).length);
      },
    });
    await syncCatalog({ force: true }, t.d);
    expect(new Set(seen)).toEqual(new Set([3]));
    expect((await searchCatalog(db, "fexo"))[0]?.item.id).toBe("i-new");
  });

  it("keeps (as retired) a row the shop points at that the new snapshot dropped", async () => {
    const db = fresh();
    await syncCatalog({}, deps(db, () => buildSnapshot(1, KNOWN_ITEMS)).d);
    const without = KNOWN_ITEMS.filter((r) => r.id !== "i-ace");
    await syncCatalog(
      { force: true },
      deps(db, () => buildSnapshot(2, without), {
        referencedIds: async () => ["i-ace", "i-gone"],
      }).d,
    );
    expect(await db.items.get("i-ace")).toMatchObject({ status: "retired" });
    // Not offered to a shop that does not stock it.
    expect(
      (await searchCatalog(db, "ace 500")).map((h) => h.item.id),
    ).not.toContain("i-ace");
    expect(
      (
        await searchCatalog(db, "ace 500", {
          shop: new Map([["i-ace", { inStock: true }]]),
        })
      )[0]?.item.id,
    ).toBe("i-ace");
  });

  it("waits while Data Saver is on, until 'Download now'", async () => {
    const db = fresh();
    const snap = buildSnapshot(1, KNOWN_ITEMS);
    const t = deps(db, () => snap, { env: () => ({ saveData: true }) });
    expect(await syncCatalog({}, t.d)).toEqual({ status: "paused" });
    expect(t.asked).toEqual(["/api/catalog/manifest"]);
    expect(await db.items.count()).toBe(0);
    expect(await syncCatalog({ force: true }, t.d)).toMatchObject({
      status: "updated",
    });
  });

  it("asks for persistent storage and stops when there is no room", async () => {
    const db = fresh();
    const snap = buildSnapshot(1, KNOWN_ITEMS);
    let persisted = 0;
    const full = deps(db, () => snap, {
      env: () => ({
        saveData: false,
        persist: async () => {
          persisted++;
          return true;
        },
        estimate: async () => ({ quota: 50_000_000, usage: 45_000_000 }),
      }),
    });
    expect(await syncCatalog({}, full.d)).toEqual({ status: "noSpace" });
    expect(persisted).toBe(0);
    const roomy = deps(db, () => snap, {
      env: () => ({
        saveData: false,
        persist: async () => {
          persisted++;
          return true;
        },
        estimate: async () => ({ quota: 500_000_000, usage: 1_000 }),
      }),
    });
    expect(await syncCatalog({}, roomy.d)).toMatchObject({ status: "updated" });
    expect(persisted).toBe(1);
  });

  it("says when the server cannot be reached or sends a bad manifest", async () => {
    const db = fresh();
    const offline = deps(db, () => buildSnapshot(1, KNOWN_ITEMS), {
      failAt: new Set(["/api/catalog/manifest"]),
    });
    expect(await syncCatalog({}, offline.d)).toEqual({
      status: "error",
      error: "OFFLINE",
    });
    const bad = deps(db, () => ({
      manifest: { version: 0 } as never,
      files: new Map(),
      lines: [],
    }));
    expect(await syncCatalog({}, bad.d)).toEqual({
      status: "error",
      error: "BAD_MANIFEST",
    });
    // Before the operator's first build the server answers 404: "no catalog yet", not a failure.
    const none = deps(db, () => buildSnapshot(1, KNOWN_ITEMS), {
      fetch: async () =>
        new Response(JSON.stringify({ code: "NO_CATALOG" }), { status: 404 }),
    });
    expect(await syncCatalog({}, none.d)).toEqual({
      status: "error",
      error: NO_CATALOG,
    });
    expect(none.reports.at(-1)).toMatchObject({ error: NO_CATALOG });
  });

  it("skips a line it cannot read instead of failing the chunk", async () => {
    const db = fresh();
    const rows = [
      ...KNOWN_ITEMS.slice(0, 2),
      { t: "item", id: "broken" } as never,
      { t: "thing", id: "x" } as never,
    ];
    expect(
      await syncCatalog({}, deps(db, () => buildSnapshot(1, rows)).d),
    ).toMatchObject({ status: "updated", items: 2 });
  });
});

describe("the catalog and the shop's data", () => {
  it("signing out (clearShopData) keeps the catalog; it lives in its own database", async () => {
    const store = new StoreDB(`shop-${newId()}`);
    await store.pharmacyProducts.put({
      id: "p1:ph",
      productId: "p1",
      catalogId: "i-napa",
      overrides: [],
      storeId: "s",
      createdAt: "",
      updatedAt: "",
      version: 1,
    } as never);
    const db = fresh();
    await syncCatalog({}, deps(db, () => buildSnapshot(1, KNOWN_ITEMS)).d);
    await clearShopData(store);
    expect(await store.pharmacyProducts.count()).toBe(0);
    expect(await db.items.count()).toBe(KNOWN_ITEMS.length);
    expect(CATALOG_DB_NAME).toBe("hishab-med-catalog");
    expect(store.tables.map((t) => t.name)).not.toContain("items");
  });
});

describe("searching the catalog", () => {
  async function loaded() {
    const db = fresh();
    await syncCatalog({}, deps(db, () => buildSnapshot(1, KNOWN_ITEMS)).d);
    return db;
  }
  const ids = async (db: CatalogDB, q: string, opts = {}) =>
    (await searchCatalog(db, q, opts)).map((h) => h.item.id);

  it("finds Napa 500 first for 'napa 500', also typed in Bangla digits or with the unit", async () => {
    const db = await loaded();
    expect((await ids(db, "napa 500"))[0]).toBe("i-napa");
    expect((await ids(db, "napa ৫০০"))[0]).toBe("i-napa");
    expect((await ids(db, "Napa 500mg"))[0]).toBe("i-napa");
    expect((await ids(db, "napa 500 mg"))[0]).toBe("i-napa");
    expect(await ids(db, "napa 500")).toContain("i-napa-ext");
    expect(await ids(db, "napa 500")).not.toContain("i-napa-syr");
  });

  it("finds by generic, strength and form: 'omeprazole 20 cap'", async () => {
    const db = await loaded();
    const found = await ids(db, "omeprazole 20 cap");
    expect(found[0]).toBe("i-seclo20");
    expect(found).toContain("i-losectil");
    expect(found).not.toContain("i-seclo40");
    expect(found).not.toContain("i-maxpro");
  });

  it("looks up by the most selective word when a number comes first", async () => {
    const db = await loaded();
    expect((await ids(db, "20 seclo"))[0]).toBe("i-seclo20");
    expect(await ids(db, "500")).toEqual(
      expect.arrayContaining(["i-napa", "i-ace", "i-zimax"]),
    );
  });

  it("ranks the shop's medicines with stock first, and an exact brand above a longer one", async () => {
    const db = await loaded();
    expect((await ids(db, "napa"))[0]).toBe("i-napa");
    const shop = new Map([["i-napa-ext", { inStock: true }]]);
    expect((await ids(db, "napa", { shop }))[0]).toBe("i-napa-ext");
    // A brand match above a generic one: "ace" is the brand Ace, not every paracetamol.
    expect((await ids(db, "ace"))[0]).toBe("i-ace");
  });

  it("needs two characters, and leaves out what the shop already lists", async () => {
    const db = await loaded();
    expect(await ids(db, "n")).toEqual([]);
    expect(
      await ids(db, "napa", { exclude: new Set(["i-napa"]) }),
    ).not.toContain("i-napa");
  });

  it("gives each hit its form, company and shop name", async () => {
    const db = await loaded();
    const [hit] = await searchCatalog(db, "seclo 20");
    expect(hit.name).toBe("Seclo 20 mg Cap");
    expect(hit.company?.short).toBe("Square");
    expect(hit.form?.base).toBe("cap");
    expect((await catalogItem(db, "i-zimax"))?.item.rx).toBe("antibiotic");
    expect(await catalogItem(db, "nope")).toBeNull();
  });
});

describe("catalog facts at the counter", () => {
  it("banned blocks until the owner's override for this version; recalls name batches", async () => {
    const db = fresh();
    await syncCatalog({}, deps(db, () => buildSnapshot(7, KNOWN_ITEMS)).d);
    const facts = await catalogFactsFor(db, [
      "i-banned",
      "i-recall",
      "i-zimax",
      null,
    ]);
    expect(facts.version).toBe(7);
    expect(counterRuleOf({ catalogId: "i-banned" }, facts)).toBe("banned");
    expect(
      counterRuleOf(
        { catalogId: "i-banned", bannedOk: { v: 7, reason: "checked" } },
        facts,
      ),
    ).toBe("ok");
    expect(
      counterRuleOf(
        { catalogId: "i-banned", bannedOk: { v: 6, reason: "old" } },
        facts,
      ),
    ).toBe("banned");
    expect(counterRuleOf({ catalogId: "i-recall" }, facts)).toBe(
      "recalledBatches",
    );
    expect(counterRuleOf({ catalogId: null }, facts)).toBe("ok");
    expect(salePhSnapshot({ catalogId: "i-zimax" }, facts)).toEqual({
      rx: "antibiotic",
      gen: "Azithromycin",
    });
    // The shop's own class counts when stricter; a custom medicine keeps its own text.
    expect(
      salePhSnapshot(
        { catalogId: null, rxClass: "rx", generic: "Herbal mix" },
        facts,
      ),
    ).toEqual({ rx: "rx", gen: "Herbal mix" });
    expect(salePhSnapshot({ catalogId: "unknown-id" }, facts)).toEqual({
      rx: "unknown",
      gen: "",
    });
  });
});
