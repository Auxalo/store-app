import "fake-indexeddb/auto";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CatalogDB, readCatalogState } from "@/features/pharmacy/catalog/db";
import { searchCatalog } from "@/features/pharmacy/catalog/search";
import {
  resetCatalogSyncForTests,
  syncCatalog,
} from "@/features/pharmacy/catalog/sync";
import { newId } from "@/lib/ids";
import { readRawDir } from "../../../scripts/catalog/ocl";
import { loadOverrides } from "../../../scripts/catalog/overrides";
import { buildCatalog } from "../../../scripts/catalog/pipeline";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import { chunkResponse, manifestResponse } from "../catalog/serve";
import { CATALOG_COL, invalidateCatalogCache } from "../catalog/store";
import { resetRateLimits } from "../rate-limit";

vi.mock("server-only", () => ({}));

/**
 * The whole catalog path, server to device (spec Phase 1C acceptance): the operator's build of the
 * test fixture, the public manifest and chunk endpoints, the device's download (sha256, unzip,
 * staging, swap), and search on what arrived. The two halves are tested apart elsewhere; this
 * checks they agree on the wire (row tags, fields, tokens, hashes).
 */

let mongo: TestMongo;
const FIXTURES = join(process.cwd(), "scripts", "catalog", "fixtures");

beforeAll(async () => {
  mongo = await startMongo();
  await buildCatalog(
    mongo.db,
    await readRawDir(FIXTURES),
    await loadOverrides([
      join(process.cwd(), "scripts", "catalog", "overrides.json"),
      join(FIXTURES, "overrides.json"),
    ]),
    { chunkRows: 10 },
  );
  invalidateCatalogCache(mongo.db);
}, 120_000);
afterAll(async () => {
  await mongo?.stop();
});
afterEach(() => {
  resetCatalogSyncForTests();
  resetRateLimits();
});

/** The device's fetch, answered by the real route logic. */
function serverFetch(failOnce?: string) {
  const asked: string[] = [];
  let failed = false;
  const impl = (async (input: RequestInfo | URL) => {
    const path = String(input);
    asked.push(path);
    if (path === failOnce && !failed) {
      failed = true;
      throw new TypeError("network");
    }
    const request = new Request(`http://localhost${path}`, {
      headers: { "x-forwarded-for": "10.1.1.1" },
    });
    if (path === "/api/catalog/manifest")
      return manifestResponse(mongo.db, request);
    const m = /^\/api\/catalog\/chunk\/(\d+)\/(\d+)$/.exec(path);
    if (m) return chunkResponse(mongo.db, request, m[1], m[2]);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetch: impl, asked };
}

const deps = (db: CatalogDB, fetchImpl: typeof fetch) => ({
  db,
  fetch: fetchImpl,
  referencedIds: async () => [],
  idle: async () => {},
  now: () => Date.parse("2026-12-11T10:00:00Z"),
  env: () => ({ saveData: false }),
  report: () => {},
});

describe("the catalog from the operator's build to a search on the device", () => {
  let db: CatalogDB;

  it("downloads what the server serves, resuming after an interrupted chunk", async () => {
    db = new CatalogDB(`e2e-${newId()}`);
    const first = serverFetch("/api/catalog/chunk/1/2");
    const broken = await syncCatalog({}, deps(db, first.fetch));
    expect(broken.status).toBe("error");
    // Nothing half-downloaded is searchable.
    expect(await db.items.count()).toBe(0);

    const again = serverFetch();
    const result = await syncCatalog({ force: true }, deps(db, again.fetch));
    expect(result).toMatchObject({ status: "updated", version: 1 });
    // Resumed: the chunks that had arrived were not asked again.
    expect(again.asked).not.toContain("/api/catalog/chunk/1/0");
    expect(again.asked).toContain("/api/catalog/chunk/1/2");

    const shipped = await mongo.db
      .collection(CATALOG_COL.items)
      .countDocuments({
        status: { $in: ["active", "suspended", "banned", "recalled"] },
      });
    expect(await db.items.count()).toBe(shipped);
    expect(await readCatalogState(db)).toMatchObject({ version: 1 });
  });

  it("finds the right medicine first: brand + strength, generic + form, Bangla digits, number first", async () => {
    const top = async (q: string) => (await searchCatalog(db, q))[0];

    const napa = await top("napa 500");
    expect(napa?.item).toMatchObject({ brand: "Napa", strength: "500 mg" });
    expect((await top("napa ৫০০"))?.item.id).toBe(napa?.item.id);
    expect((await top("500 napa"))?.item.id).toBe(napa?.item.id);

    const omeprazole = await top("omeprazole 20 cap");
    expect(omeprazole?.item.genericText.toLowerCase()).toContain("omeprazole");
    expect(omeprazole?.item).toMatchObject({
      strength: "20 mg",
      formId: "cap",
    });
    expect(omeprazole?.name).toMatch(/20 mg/);
  });
});
