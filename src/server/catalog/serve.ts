import type { Db } from "mongodb";
import { catalogDeltaQuerySchema } from "@/schemas/catalog";
import { clientAddress } from "../client-address";
import { HttpError } from "../http";
import { checkBudget } from "../rate-limit";
import { catalogChunk, catalogDelta, catalogManifest } from "./store";

/**
 * The public catalog endpoints (plan §4.3): registry data, so no sign-in. Each address may ask 60
 * times a minute (a full download is about 20 chunks and the manifest). The manifest and the delta
 * are never cached (a new version must be seen); a chunk never changes once written (its address names the
 * version), so it is cached for a year by browsers and any CDN.
 *
 * Chunks are sent as stored: gzipped NDJSON, `Content-Type: application/gzip`, WITHOUT
 * `Content-Encoding`, so the bytes the device receives are the bytes the manifest's sha256 is of
 * (the device unzips them itself with DecompressionStream). Same origin: the CSP's
 * `connect-src 'self'` already allows it, and the service worker leaves /api/* to the network.
 */

export const CATALOG_RATE_PER_MIN = 60;

export const MANIFEST_CACHE = "no-cache";
export const CHUNK_CACHE = "public, max-age=31536000, immutable";

export { clientAddress };

function limit(request: Request, now?: number) {
  checkBudget(
    `catalog:${clientAddress(request)}`,
    CATALOG_RATE_PER_MIN,
    60_000,
    now,
  );
}

const json = (status: number, body: unknown, cache = MANIFEST_CACHE) =>
  jsonText(status, JSON.stringify(body), cache);

const jsonText = (status: number, body: string, cache = MANIFEST_CACHE) =>
  new Response(body, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cache,
    },
  });

const failure = (error: unknown): Response => {
  if (error instanceof HttpError)
    return json(error.status, { code: error.code }, "no-store");
  throw error;
};

/** `GET /api/catalog/manifest`. 404 NO_CATALOG before the first build. */
export async function manifestResponse(
  db: Db,
  request: Request,
): Promise<Response> {
  try {
    limit(request);
  } catch (error) {
    return failure(error);
  }
  const manifest = await catalogManifest(db);
  if (!manifest) return json(404, { code: "NO_CATALOG" });
  return json(200, manifest);
}

/**
 * `GET /api/catalog/delta?since=N` (Phase 5): what changed after version N, or `full: true` when the
 * device should download the snapshot (more than 6 versions behind, another row format, too many
 * rows, an unknown version). 400 without a whole-number `since`, 404 NO_CATALOG before the first
 * build.
 */
export async function deltaResponse(
  db: Db,
  request: Request,
): Promise<Response> {
  try {
    limit(request);
  } catch (error) {
    return failure(error);
  }
  const query = catalogDeltaQuerySchema.safeParse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  if (!query.success) return json(400, { code: "INVALID_INPUT" }, "no-store");
  const delta = await catalogDelta(db, query.data.since);
  if (!delta) return json(404, { code: "NO_CATALOG" });
  return jsonText(200, delta);
}

const INT = /^\d{1,9}$/;

/** `GET /api/catalog/chunk/{version}/{n}`. 404 for a chunk that does not exist (any more). */
export async function chunkResponse(
  db: Db,
  request: Request,
  version: string,
  n: string,
): Promise<Response> {
  try {
    limit(request);
  } catch (error) {
    return failure(error);
  }
  if (!INT.test(version) || !INT.test(n))
    return json(404, { code: "NOT_FOUND" }, "no-store");
  const chunk = await catalogChunk(db, Number(version), Number(n));
  if (!chunk) return json(404, { code: "NOT_FOUND" }, "no-store");
  return new Response(chunk.bytes as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": "application/gzip",
      "Content-Length": String(chunk.bytes.byteLength),
      "Cache-Control": CHUNK_CACHE,
      ETag: `"${chunk.sha256}"`,
      "X-Content-SHA256": chunk.sha256,
    },
  });
}
