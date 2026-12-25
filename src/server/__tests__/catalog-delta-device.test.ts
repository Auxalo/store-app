import "fake-indexeddb/auto";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CatalogDB } from "@/features/pharmacy/catalog/db";
import { searchCatalog } from "@/features/pharmacy/catalog/search";
import {
  resetCatalogSyncForTests,
  syncCatalog,
} from "@/features/pharmacy/catalog/sync";
import { newId } from "@/lib/ids";
import { type RawRecord, readRawDir } from "../../../scripts/catalog/ocl";
import { loadOverrides } from "../../../scripts/catalog/overrides";
import { buildCatalog } from "../../../scripts/catalog/pipeline";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import {
  chunkResponse,
  deltaResponse,
  manifestResponse,
} from "../catalog/serve";
import { resetRateLimits } from "../rate-limit";

vi.mock("server-only", () => ({}));

/**
 * The operator's build, the public endpoints and the device's own code together: a device that
 * takes the changes ends with exactly the catalog of one that downloads it whole.
 */

const FIXTURES = join(process.cwd(), "scripts", "catalog", "fixtures");
let mongo: TestMongo;
beforeAll(async () => {
  mongo = await startMongo();
}, 120_000);
afterAll(async () => {
  resetCatalogSyncForTests();
  await mongo?.stop();
});

function device() {
  const db = new CatalogDB(`catalog-${newId()}`);
  const asked: string[] = [];
  const update = () => {
    resetRateLimits();
    resetCatalogSyncForTests();
    return syncCatalog(
      { force: true },
      {
        db,
        fetch: (async (input: RequestInfo | URL) => {
          const path = String(input);
          asked.push(path);
          const request = new Request(new URL(path, "http://localhost"));
          if (path.startsWith("/api/catalog/manifest"))
            return manifestResponse(mongo.db, request);
          if (path.startsWith("/api/catalog/delta"))
            return deltaResponse(mongo.db, request);
          const [version, n] = path.split("/").slice(-2);
          return chunkResponse(mongo.db, request, version, n);
        }) as typeof fetch,
        referencedIds: async () => [],
        idle: async () => {},
        report: () => {},
      },
    );
  };
  const contents = () =>
    Promise.all(
      [db.items, db.generics, db.companies, db.forms].map((t) => t.toArray()),
    );
  return { db, asked, update, contents };
}

it("a delta ends where a whole download ends, and misspelt searches work on it", async () => {
  const overrides = await loadOverrides([
    join(process.cwd(), "scripts", "catalog", "overrides.json"),
    join(FIXTURES, "overrides.json"),
  ]);
  const raw = await readRawDir(FIXTURES);
  const without = (brand: string): RawRecord[] =>
    raw.filter((r) => r.brand !== brand);
  // The first version has no Seclo at all.
  await buildCatalog(mongo.db, without("Seclo"), overrides);
  const old = device();
  expect(await old.update()).toMatchObject({ status: "updated", version: 1 });
  expect(await searchCatalog(old.db, "seklo")).toEqual([]);

  await buildCatalog(mongo.db, raw, overrides);
  old.asked.length = 0;
  expect(await old.update()).toMatchObject({ status: "updated", version: 2 });
  expect(old.asked).toEqual([
    "/api/catalog/manifest",
    "/api/catalog/delta?since=1",
  ]);

  const fresh = device();
  await fresh.update();
  expect(fresh.asked.some((p) => p.includes("/chunk/"))).toBe(true);
  expect(await old.contents()).toEqual(await fresh.contents());

  const brands = async (query: string) =>
    (await searchCatalog(old.db, query)).map((h) => [h.item.brand, h.stage]);
  expect((await brands("seklo"))[0]).toEqual(["Seclo", "phonetic"]);
  expect((await brands("নাপা"))[0]).toEqual(["Napa", "translit"]);
});
