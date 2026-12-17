import { createHash } from "node:crypto";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { catalogManifestSchema } from "@/schemas/catalog";
import { readRawDir } from "../../../scripts/catalog/ocl";
import { loadOverrides } from "../../../scripts/catalog/overrides";
import { buildCatalog } from "../../../scripts/catalog/pipeline";
import { startMongo, type TestMongo } from "../../../tests/helpers/mongo";
import {
  CATALOG_RATE_PER_MIN,
  CHUNK_CACHE,
  chunkResponse,
  manifestResponse,
} from "../catalog/serve";
import { CATALOG_COLLECTIONS, invalidateCatalogCache } from "../catalog/store";
import { clientAddress } from "../client-address";
import { resetRateLimits } from "../rate-limit";

vi.mock("server-only", () => ({}));

let mongo: TestMongo;
const FIXTURES = join(process.cwd(), "scripts", "catalog", "fixtures");

beforeAll(async () => {
  mongo = await startMongo();
}, 120_000);
afterAll(async () => {
  await mongo?.stop();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimits();
});

/** A request as the platform's proxy passes it on: whatever the client sent, then its real address. */
const req = (path: string, ip = "10.0.0.1", claimed = "203.0.113.7") =>
  new Request(`http://localhost${path}`, {
    headers: { "x-forwarded-for": `${claimed}, ${ip}` },
  });

describe("the public catalog endpoints", () => {
  it("answer 404 NO_CATALOG before the first build, without caching it", async () => {
    const res = await manifestResponse(mongo.db, req("/api/catalog/manifest"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: "NO_CATALOG" });
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("serve the manifest (never cached) and immutable gzipped chunks whose sha256 matches", async () => {
    await buildCatalog(
      mongo.db,
      await readRawDir(FIXTURES),
      await loadOverrides([
        join(process.cwd(), "scripts", "catalog", "overrides.json"),
        join(FIXTURES, "overrides.json"),
      ]),
      { chunkRows: 20 },
    );
    invalidateCatalogCache(mongo.db);
    const res = await manifestResponse(mongo.db, req("/api/catalog/manifest"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    const manifest = catalogManifestSchema.parse(await res.json());
    expect(manifest.version).toBe(1);
    expect(manifest.chunks.length).toBeGreaterThan(1);
    let rows = 0;
    for (const [n, c] of manifest.chunks.entries()) {
      expect(c.url).toBe(`/api/catalog/chunk/1/${n}`);
      const chunk = await chunkResponse(mongo.db, req(c.url), "1", String(n));
      expect(chunk.status).toBe(200);
      expect(chunk.headers.get("cache-control")).toBe(CHUNK_CACHE);
      expect(chunk.headers.get("content-type")).toBe("application/gzip");
      // Sent as stored: no Content-Encoding, so the device hashes exactly these bytes.
      expect(chunk.headers.get("content-encoding")).toBeNull();
      const bytes = new Uint8Array(await chunk.arrayBuffer());
      expect(bytes.byteLength).toBe(c.bytes);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(c.sha256);
      rows += gunzipSync(bytes).toString("utf8").trim().split("\n").length;
    }
    expect(rows).toBe(manifest.chunks.reduce((n, c) => n + c.rows, 0));
  });

  it("answer 404 for a chunk that does not exist or a malformed address", async () => {
    for (const [v, n] of [
      ["1", "999"],
      ["7", "0"],
      ["x", "0"],
      ["1", "-1"],
      ["1", "1e3"],
    ]) {
      const res = await chunkResponse(mongo.db, req("/c"), v, n);
      expect(res.status, `${v}/${n}`).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("allow 60 requests a minute per address, then 429", async () => {
    vi.stubEnv("E2E_DISABLE_RATE_LIMIT", "");
    for (let i = 0; i < CATALOG_RATE_PER_MIN; i++)
      expect(
        (await manifestResponse(mongo.db, req("/m", "10.9.9.9"))).status,
      ).toBe(200);
    const limited = await chunkResponse(
      mongo.db,
      req("/c", "10.9.9.9"),
      "1",
      "0",
    );
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ code: "RATE_LIMITED" });
    // Another address is not affected.
    expect(
      (await manifestResponse(mongo.db, req("/m", "10.9.9.8"))).status,
    ).toBe(200);
    // Claiming another address first in x-forwarded-for does not get round it.
    expect(
      (
        await manifestResponse(
          mongo.db,
          req(
            "/m",
            "10.9.9.9",
            `198.51.100.${Math.floor(Math.random() * 250)}`,
          ),
        )
      ).status,
    ).toBe(429);
  });

  it("key the limit on the address the proxy wrote, never the client's own claim", () => {
    const at = (headers: Record<string, string>) =>
      clientAddress(new Request("http://localhost/m", { headers }));
    expect(at({ "x-forwarded-for": "6.6.6.6, 10.0.0.5" })).toBe("10.0.0.5");
    expect(at({ "x-forwarded-for": "10.0.0.5" })).toBe("10.0.0.5");
    expect(at({ "x-real-ip": "10.0.0.6", "x-forwarded-for": "6.6.6.6" })).toBe(
      "10.0.0.6",
    );
    expect(at({})).toBe("?");
  });

  it("the catalog is global: no catalog record belongs to a shop", async () => {
    for (const name of CATALOG_COLLECTIONS)
      expect(
        await mongo.db
          .collection(name)
          .countDocuments({ storeId: { $exists: true } }),
        name,
      ).toBe(0);
  });
});
