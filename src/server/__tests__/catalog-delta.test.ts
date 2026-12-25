import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Db } from "mongodb";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CATALOG_DELTA_MAX_VERSIONS } from "@/lib/catalog-delta";
import { planCatalogQueries, tokensMatch } from "@/lib/catalog-tokens";
import {
  type CatalogChunkRow,
  type CatalogDelta,
  catalogDeltaPath,
  catalogDeltaSchema,
} from "@/schemas/catalog";
import { type RawRecord, readRawDir } from "../../../scripts/catalog/ocl";
import {
  loadOverrides,
  type Overrides,
} from "../../../scripts/catalog/overrides";
import { buildCatalog } from "../../../scripts/catalog/pipeline";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import {
  CATALOG_RATE_PER_MIN,
  deltaResponse,
  manifestResponse,
} from "../catalog/serve";
import { CATALOG_COL, catalogChunk, catalogManifest } from "../catalog/store";
import { resetRateLimits } from "../rate-limit";

vi.mock("server-only", () => ({}));

/**
 * What changed since a device's version (plan §4.3, Phase 5): the change list each build stores and
 * `GET /api/catalog/delta?since=N`. The tests run in order: every one publishes on the one before.
 */

const FIXTURES = join(process.cwd(), "scripts", "catalog", "fixtures");
let mongo: TestMongo;
let overrides: Overrides;
let fixture: RawRecord[];

beforeAll(async () => {
  mongo = await startMongo();
  overrides = await loadOverrides([
    join(process.cwd(), "scripts", "catalog", "overrides.json"),
    join(FIXTURES, "overrides.json"),
  ]);
  fixture = await readRawDir(FIXTURES);
}, 120_000);
afterAll(async () => {
  await mongo?.stop();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimits();
});

const get = (path: string, ip = "10.0.0.1", db: Db = mongo.db) =>
  deltaResponse(
    db,
    new Request(`http://localhost${path}`, {
      headers: { "x-forwarded-for": ip },
    }),
  );
async function delta(since: number): Promise<CatalogDelta> {
  const res = await get(catalogDeltaPath(since));
  expect(res.status).toBe(200);
  return catalogDeltaSchema.parse(await res.json());
}

/** The live snapshot, by kind and id. */
async function snapshot(): Promise<Map<string, CatalogChunkRow>> {
  const manifest = await catalogManifest(mongo.db);
  const rows = new Map<string, CatalogChunkRow>();
  for (const n of manifest?.chunks.keys() ?? []) {
    const chunk = await catalogChunk(mongo.db, manifest?.version as number, n);
    for (const line of gunzipSync(chunk?.bytes as Uint8Array)
      .toString("utf8")
      .trim()
      .split("\n")) {
      const row = JSON.parse(line) as CatalogChunkRow;
      rows.set(`${row.t}:${row.id}`, row);
    }
  }
  return rows;
}

/** The registry with Napa's DAR flag set to `flag`. */
const withFlag = (flag: string) =>
  fixture.map((r) => (r.brand === "Napa" ? { ...r, darFlag: flag } : r));
const publish = (raw: RawRecord[]) => buildCatalog(mongo.db, raw, overrides);

describe("the delta endpoint", () => {
  let first: Map<string, CatalogChunkRow>;

  it("answers 404 before the first build and 400 without a whole number", async () => {
    const none = await get(catalogDeltaPath(1));
    expect(none.status).toBe(404);
    expect(await none.json()).toEqual({ code: "NO_CATALOG" });
    for (const path of ["", "?since=", "?since=-1", "?since=1.5", "?since=x"]) {
      const res = await get(`/api/catalog/delta${path}`);
      expect(res.status, path).toBe(400);
      expect(await res.json()).toEqual({ code: "INVALID_INPUT" });
    }
  });

  it("the first build has no change list; a device on it has nothing to do", async () => {
    expect((await publish(fixture)).delta).toBeUndefined();
    first = await snapshot();
    expect(
      await mongo.db.collection(CATALOG_COL.changes).countDocuments(),
    ).toBe(0);
    expect(await delta(1)).toMatchObject({
      full: false,
      from: 1,
      version: 1,
      changed: [],
      removed: [],
    });
  });

  it("sends only what changed: put on the old snapshot, it makes the new one", async () => {
    const report = await publish(
      withFlag("renewed").filter((r) => r.brand !== "Comet"),
    );
    expect(report.version).toBe(2);
    expect(report.delta?.changed).toBeGreaterThan(0);
    expect(report.delta?.removed).toBeGreaterThan(0);

    const res = await get(catalogDeltaPath(1));
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("content-type")).toContain("application/json");
    const d = await delta(1);
    if (d.full) throw new Error(`full: ${d.reason}`);
    expect(d.changed).toHaveLength(report.delta?.changed as number);
    expect(d.changed.length + d.removed.length).toBeLessThan(first.size / 2);
    const rows = new Map(first);
    for (const row of d.changed) rows.set(`${row.t}:${row.id}`, row);
    for (const ref of d.removed) rows.delete(`${ref.t}:${ref.id}`);
    const now = await snapshot();
    expect(rows.size).toBe(now.size);
    for (const [key, row] of now) expect(rows.get(key), key).toEqual(row);
  });

  it("joins several versions, up to 6 behind; further back it is the whole snapshot", async () => {
    for (let v = 3; v <= 8; v++)
      expect((await publish(withFlag(`flag ${v}`))).version).toBe(v);
    const now = await snapshot();
    for (let since = 2; since < 8; since++) {
      const d = await delta(since);
      if (d.full) throw new Error(`${since} full: ${d.reason}`);
      expect(d).toMatchObject({ from: since, version: 8 });
      // Every version touched Napa: it is sent once, as it is now.
      const keys = d.changed.map((r) => `${r.t}:${r.id}`);
      expect(new Set(keys).size).toBe(keys.length);
      for (const row of d.changed)
        expect(now.get(`${row.t}:${row.id}`)).toEqual(row);
    }
    expect(await delta(1)).toMatchObject({ full: true, reason: "tooOld" });
    for (const since of [0, 9, 999_999_999])
      expect(await delta(since)).toMatchObject({
        full: true,
        version: 8,
        reason: "unknownVersion",
      });
    // Lists no delta reaches back to are gone.
    const kept = await mongo.db
      .collection(CATALOG_COL.changes)
      .find({}, { projection: { _id: 1 } })
      .sort({ _id: 1 })
      .toArray();
    expect(kept.map((c) => c._id as unknown)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(kept).toHaveLength(CATALOG_DELTA_MAX_VERSIONS);
  });

  it("a missing change list or another row format means the whole snapshot", async () => {
    const changes = mongo.db.collection<{ _id: number }>(CATALOG_COL.changes);
    await publish(withFlag("nine"));
    await changes.deleteOne({ _id: 7 });
    expect(await delta(6)).toMatchObject({
      full: true,
      reason: "unknownVersion",
    });
    expect((await delta(7)).full).toBe(false);
    // (Version 8 as if an older format had made it.)
    await changes.updateOne({ _id: 8 }, {
      $set: { fromSchema: 0 },
    } as never);
    await publish(withFlag("ten"));
    expect(await delta(7)).toMatchObject({ full: true, reason: "schema" });
    expect((await delta(8)).full).toBe(false);
  });

  it("works an answer out once: many devices ask the day after a build", async () => {
    await publish(withFlag("eleven"));
    let reads = 0;
    const real = mongo.db.collection.bind(mongo.db);
    const spy = vi
      .spyOn(mongo.db, "collection")
      .mockImplementation((name: string) => {
        if (name === CATALOG_COL.changes) reads++;
        return real(name) as never;
      });
    try {
      const a = await delta(10);
      expect(await delta(10)).toEqual(a);
      expect(reads).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("shares the 60 requests a minute with the other catalog endpoints", async () => {
    vi.stubEnv("E2E_DISABLE_RATE_LIMIT", "");
    const ip = "10.7.7.7";
    for (let i = 0; i < CATALOG_RATE_PER_MIN; i++)
      expect((await get(catalogDeltaPath(10), ip)).status).toBe(200);
    const limited = await get(catalogDeltaPath(10), ip);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ code: "RATE_LIMITED" });
    const manifest = await manifestResponse(
      mongo.db,
      new Request("http://localhost/m", { headers: { "x-forwarded-for": ip } }),
    );
    expect(manifest.status).toBe(429);
    expect((await get(catalogDeltaPath(10), "10.7.7.8")).status).toBe(200);
  });
});

describe("search tokens in the build", () => {
  it("'seklo' finds Seclo and 'নাপা' finds Napa in the rows devices get", async () => {
    const items = [...(await snapshot()).values()].filter(
      (r) => r.t === "item",
    );
    const find = (query: string) => {
      for (const plan of planCatalogQueries(query)) {
        const hits = items.filter(
          (i) =>
            i.tok.some((t) => t.startsWith(plan.lead)) &&
            tokensMatch(i.tok, plan.rest),
        );
        if (hits.length > 0) return hits.map((i) => i.brand);
      }
      return [];
    };
    expect(find("seklo")).toContain("Seclo");
    expect(find("নাপা")).toContain("Napa");
  });
});
