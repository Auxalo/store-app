import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "@/lib/ids";
import type { CatalogDelta } from "@/schemas/catalog";
import { CatalogDB, readCatalogState, readStagingState } from "../db";
import { readCatalogMisses } from "../miss-log";
import type { CatalogProgress } from "../progress";
import { searchCatalog } from "../search";
import {
  type CatalogSyncDeps,
  resetCatalogSyncForTests,
  syncCatalog,
} from "../sync";
import {
  buildSnapshot,
  deltaBetween,
  item,
  KNOWN_ITEMS,
  type Row,
  type Snapshot,
  serve,
} from "./fixtures";

/**
 * Catalog updates by delta (spec Phase 5 §6): only the changed rows are downloaded and written in
 * place, and the device ends up with exactly what a whole download gives. Whenever that cannot be
 * done, the whole snapshot is downloaded instead.
 */

const fresh = () => new CatalogDB(`catalog-${newId()}`);
const FEXO = item("i-new", "Fexo", "120 mg", "tab", "co-sq", []);
const change = (id: string, changes: Record<string, unknown>) =>
  KNOWN_ITEMS.map((r) => (r.id === id ? { ...r, ...changes } : r));

function deps(
  db: CatalogDB,
  snapshot: Snapshot,
  extra: Partial<CatalogSyncDeps> & {
    failAt?: Set<string>;
    delta?: (since: number) => unknown;
  } = {},
) {
  const { failAt, delta, ...rest } = extra;
  const served = serve(() => snapshot, { failAt, delta });
  const reports: Array<Partial<CatalogProgress>> = [];
  const d: Partial<CatalogSyncDeps> = {
    db,
    fetch: served.fetch,
    referencedIds: async () => [],
    idle: async () => {},
    now: () => Date.parse("2026-12-11T10:00:00Z"),
    env: () => ({ saveData: false }),
    report: (changes) => reports.push(changes),
    ...rest,
  };
  const chunks = () => served.asked.filter((u) => u.includes("/chunk/"));
  return { d, asked: served.asked, chunks, reports };
}

async function on(first: Snapshot, extra: Partial<CatalogSyncDeps> = {}) {
  const db = fresh();
  await syncCatalog({}, deps(db, first, extra).d);
  return db;
}

async function contents(db: CatalogDB) {
  const [items, generics, companies, forms] = await Promise.all([
    db.items.toArray(),
    db.generics.toArray(),
    db.companies.toArray(),
    db.forms.toArray(),
  ]);
  return { items, generics, companies, forms };
}

afterEach(() => resetCatalogSyncForTests());

describe("updating the catalog by a delta", () => {
  it("writes only what changed, in place, and ends where a whole download ends", async () => {
    const v1 = buildSnapshot(1, KNOWN_ITEMS);
    const renamed = change("i-maxpro", {
      ...item("i-maxpro", "Maxpro MUPS", "20 mg", "tab", "co-inc", [
        ["g-esom", "Esomeprazole"],
      ]),
      v: 2,
    });
    const v2 = buildSnapshot(2, [
      ...renamed.filter((r) => r.id !== "i-ace"),
      FEXO,
    ]);
    const db = await on(v1);
    const before = await readCatalogState(db);
    const t = deps(db, v2, { delta: deltaBetween([v1, v2]) });
    expect(await syncCatalog({ force: true }, t.d)).toEqual({
      status: "updated",
      version: 2,
      items: KNOWN_ITEMS.length,
    });
    expect(t.asked).toEqual([
      "/api/catalog/manifest",
      "/api/catalog/delta?since=1",
    ]);
    expect(await contents(db)).toEqual(await contents(await on(v2)));
    expect(await readCatalogState(db)).toMatchObject({
      version: 2,
      deltaFrom: 1,
      items: KNOWN_ITEMS.length,
      companies: 4,
      bytes: before?.bytes,
    });
    expect(t.reports.at(-1)).toMatchObject({
      status: "ready",
      version: 2,
      target: null,
    });
    // Found by its new words, no longer by what it was.
    expect((await searchCatalog(db, "mups"))[0]?.item.id).toBe("i-maxpro");
    expect((await searchCatalog(db, "fexo"))[0]?.item.id).toBe("i-new");
    expect(await searchCatalog(db, "ace 500")).toEqual([]);
  });

  it("takes several versions at once, then has nothing to do", async () => {
    const v1 = buildSnapshot(1, KNOWN_ITEMS);
    const v2 = buildSnapshot(2, [...KNOWN_ITEMS, FEXO]);
    const v3 = buildSnapshot(3, change("i-napa", { status: "suspended" }));
    const db = await on(v1);
    const t = deps(db, v3, { delta: deltaBetween([v1, v2, v3]) });
    expect(await syncCatalog({ force: true }, t.d)).toMatchObject({
      status: "updated",
      version: 3,
    });
    expect(t.chunks()).toEqual([]);
    expect(await db.items.get("i-new")).toBeUndefined();
    expect((await db.items.get("i-napa"))?.status).toBe("suspended");
    expect(await syncCatalog({ force: true }, t.d)).toEqual({
      status: "upToDate",
      version: 3,
    });
  });

  it("keeps (as retired) a dropped medicine the shop points at, and asks for the shop's ids only then", async () => {
    const v1 = buildSnapshot(1, KNOWN_ITEMS);
    const v2 = buildSnapshot(2, [...KNOWN_ITEMS, FEXO]);
    const v3 = buildSnapshot(
      3,
      KNOWN_ITEMS.filter((r) => r.id !== "i-ace" && r.id !== "i-zimax"),
    );
    const db = await on(v1);
    let asked = 0;
    const referencedIds = async () => {
      asked++;
      return ["i-ace", "i-gone"];
    };
    await syncCatalog(
      { force: true },
      deps(db, v2, { referencedIds, delta: deltaBetween([v1, v2]) }).d,
    );
    expect(asked).toBe(0);
    await syncCatalog(
      { force: true },
      deps(db, v3, { referencedIds, delta: deltaBetween([v1, v2, v3]) }).d,
    );
    expect(asked).toBe(1);
    expect(await db.items.get("i-ace")).toMatchObject({ status: "retired" });
    expect(await db.items.get("i-zimax")).toBeUndefined();
    expect(await db.items.get("i-gone")).toBeUndefined();
  });

  it("throws away a half download of the snapshot it no longer needs", async () => {
    const v1 = buildSnapshot(1, KNOWN_ITEMS);
    const v2 = buildSnapshot(2, [...KNOWN_ITEMS, FEXO], 20);
    const db = await on(v1);
    // An older server: no delta endpoint, and the signal is lost on the second chunk.
    await syncCatalog(
      { force: true },
      deps(db, v2, { failAt: new Set([v2.manifest.chunks[1].url]) }).d,
    );
    expect((await readStagingState(db))?.lastChunk).toBe(0);
    await syncCatalog(
      { force: true },
      deps(db, v2, { delta: deltaBetween([v1, v2]) }).d,
    );
    expect((await readCatalogState(db))?.version).toBe(2);
    expect(await readStagingState(db)).toBeNull();
    expect(await db.stageItems.count()).toBe(0);
  });

  it("keeps the miss log, by a delta and by a whole download", async () => {
    const v1 = buildSnapshot(1, KNOWN_ITEMS);
    const v2 = buildSnapshot(2, [...KNOWN_ITEMS, FEXO]);
    const db = await on(v1);
    await searchCatalog(db, "qqwwrr");
    await syncCatalog(
      { force: true },
      deps(db, v2, { delta: deltaBetween([v1, v2]) }).d,
    );
    await syncCatalog({ force: true }, deps(db, buildSnapshot(9, [FEXO])).d);
    expect((await readCatalogMisses(db)).map((m) => m.q)).toEqual(["qqwwrr"]);
  });
});

describe("when a delta cannot be used, the whole snapshot is downloaded", () => {
  const v1 = buildSnapshot(1, KNOWN_ITEMS);
  const v2 = buildSnapshot(2, [...KNOWN_ITEMS, FEXO]);
  const good = deltaBetween([v1, v2])(1) as Extract<
    CatalogDelta,
    { full: false }
  >;

  const answers: Array<[string, (() => unknown) | undefined]> = [
    ["the server knows no deltas", undefined],
    [
      "the server says so",
      () => ({ full: true, version: 2, schema: 1, reason: "tooBig" }),
    ],
    ["the server fails", () => new Response("", { status: 500 })],
    ["it is not JSON", () => new Response("<html>")],
    [
      "it has a row this app cannot read",
      () => ({ ...good, changed: [{ t: "item", id: "broken" }] }),
    ],
    ["it starts from another version", () => ({ ...good, from: 3 })],
    ["it is of another row format", () => ({ ...good, schema: 2 })],
    [
      "it does not reach the manifest's version",
      () => ({ ...good, version: 1 }),
    ],
  ];
  for (const [name, delta] of answers)
    it(name, async () => {
      const db = await on(v1);
      const t = deps(db, v2, { delta });
      expect(await syncCatalog({ force: true }, t.d)).toMatchObject({
        status: "updated",
        version: 2,
      });
      expect(t.asked).toContain("/api/catalog/delta?since=1");
      expect(t.chunks()).toHaveLength(v2.manifest.chunks.length);
      expect(await readCatalogState(db)).not.toHaveProperty("deltaFrom");
      expect(await contents(db)).toEqual(await contents(await on(v2)));
    });

  it("more than 6 versions behind, another row format, or rows left out: no delta is asked for", async () => {
    const far = buildSnapshot(8, KNOWN_ITEMS);
    const other = buildSnapshot(2, KNOWN_ITEMS);
    other.manifest.schema = 2;
    const broken = buildSnapshot(1, [
      ...KNOWN_ITEMS,
      { t: "thing", id: "x" } as Row,
    ]);
    for (const [first, next] of [
      [v1, far],
      [v1, other],
      [broken, v2],
    ]) {
      const db = await on(first);
      const t = deps(db, next, { delta: () => good });
      expect(await syncCatalog({ force: true }, t.d)).toMatchObject({
        status: "updated",
        version: next.manifest.version,
      });
      expect(t.asked.filter((u) => u.includes("/delta"))).toEqual([]);
    }
  });

  it("but offline, or asked to slow down, it waits for the next try and keeps what it has", async () => {
    for (const [extra, error] of [
      [{ failAt: new Set(["/api/catalog/delta?since=1"]) }, "OFFLINE"],
      [{ delta: () => new Response("", { status: 429 }) }, "HTTP_429"],
    ] as const) {
      const db = await on(v1);
      const t = deps(db, v2, extra);
      expect(await syncCatalog({ force: true }, t.d)).toEqual({
        status: "error",
        error,
      });
      expect(t.chunks()).toEqual([]);
      expect((await readCatalogState(db))?.version).toBe(1);
    }
  });

  it("waits while Data Saver is on", async () => {
    const db = await on(v1);
    const t = deps(db, v2, {
      env: () => ({ saveData: true }),
      delta: () => good,
      now: () => Date.parse("2026-12-20T10:00:00Z"),
    });
    expect(await syncCatalog({}, t.d)).toEqual({ status: "paused" });
    expect(t.asked).toEqual(["/api/catalog/manifest"]);
  });

  it("another tab updated the catalog meanwhile: nothing is written over it", async () => {
    const db = await on(v1);
    const delta = deltaBetween([v1, v2]);
    const t = deps(db, v2, {
      delta,
      // Between the download and the write, the other tab finishes.
      idle: async () => {
        await syncCatalog({ force: true }, deps(db, v2, { delta }).d);
      },
    });
    expect(await syncCatalog({ force: true }, t.d)).toEqual({
      status: "upToDate",
      version: 2,
    });
    expect(await db.items.count()).toBe(KNOWN_ITEMS.length + 1);
  });
});
