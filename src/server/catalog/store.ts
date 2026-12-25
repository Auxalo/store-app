import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { Binary, Db } from "mongodb";
import type { CatalogStatus, MedSystem, RxClass } from "@/lib/catalog";
import {
  CATALOG_DELTA_MAX_VERSIONS,
  type CatalogChangeList,
  planCatalogDelta,
} from "@/lib/catalog-delta";
import {
  type CatalogDelta,
  type CatalogManifest,
  catalogChunkPath,
} from "@/schemas/catalog";

/**
 * The medicine catalog on the server (plan §4.2): global, read-only registry data with NO
 * `storeId`. The operator's build (scripts/catalog/build.ts) writes it; the app only reads it (the
 * public manifest, chunk and delta endpoints, and the ban/recall rule at the counter). The tenant-isolation
 * test lists these collections as global: nothing in them belongs to a shop.
 */
export const CATALOG_COL = {
  items: "medCatalogItems",
  generics: "medCatalogGenerics",
  companies: "medCatalogCompanies",
  forms: "medCatalogForms",
  /** One record, `_id: "current"`: the live version and its chunks. */
  meta: "medCatalogMeta",
  /** What the registry said, as fetched (one record per source row). */
  raw: "medCatalogRaw",
  /** The operator's review queue: near misses the build never applies on its own. */
  review: "medCatalogReview",
  /** The snapshot chunks of each version (gzipped NDJSON). */
  chunks: "medCatalogChunks",
  /** What each of the last versions changed (its change list, gzipped JSON). */
  changes: "medCatalogChanges",
} as const;

export const CATALOG_COLLECTIONS: readonly string[] =
  Object.values(CATALOG_COL);

export interface StoredCatalogItem {
  _id: string;
  v: number;
  brand: string;
  brandBn?: string;
  companyId: string;
  formId: string;
  strength: string;
  genericIds: string[];
  genericText: string;
  dar: Array<{ no: string; site?: string; flag?: string }>;
  rx: RxClass;
  system: MedSystem;
  coldChain: boolean;
  status: CatalogStatus;
  recallBatchKeys?: string[];
  mergedInto?: string;
  packs: Array<Record<string, unknown>>;
  tok: string[];
  /** Pipeline bookkeeping (never shipped): how a later build finds this row again. */
  matchKey: string;
  /** brand|strength|form|company, for a renewed DAR. */
  looseKey: string;
  /** The source rows it was built from ("ocl:<uuid>"). */
  rawKeys: string[];
  /** A hash of the shipped fields (a build bumps `v` only when it changes). */
  hash: string;
  updatedAt: string;
}

export interface StoredCatalogChunk {
  _id: string;
  version: number;
  n: number;
  rows: number;
  sha256: string;
  bytes: number;
  data: Binary;
}

/** A version's change list (src/lib/catalog-delta.ts), `_id` the version. */
export interface StoredCatalogChanges
  extends Omit<CatalogChangeList, "changed" | "removed"> {
  _id: number;
  /** Gzipped JSON: `{ changed, removed }`. */
  data: Binary;
}

export interface StoredCatalogMeta {
  _id: "current";
  version: number;
  schema: number;
  builtAt: string;
  counts: {
    items: number;
    generics: number;
    companies: number;
    forms: number;
  };
  chunks: Array<{ n: number; rows: number; sha256: string; bytes: number }>;
}

/** Indexes of the catalog (plan §13.3): run by `pnpm db:indexes` (no runtime cost for shops). */
export async function ensureCatalogIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection(CATALOG_COL.items).createIndex({ v: 1 }),
    db.collection(CATALOG_COL.items).createIndex({ "dar.no": 1 }),
    db.collection(CATALOG_COL.items).createIndex({ status: 1 }),
    db.collection(CATALOG_COL.items).createIndex({ matchKey: 1 }),
    db.collection(CATALOG_COL.items).createIndex({ looseKey: 1 }),
    db.collection(CATALOG_COL.chunks).createIndex({ version: 1, n: 1 }),
    db.collection(CATALOG_COL.review).createIndex({ status: 1, at: -1 }),
  ]);
}

// ---------------------------------------------------------------------------------------------
// Reading (the endpoints and the counter rule). The live version changes about once a month, so
// what every request would read again is remembered for a minute in this process.

const TTL_MS = 60_000;

interface Remembered<T> {
  at: number;
  value: T;
}
const metaCache = new WeakMap<Db, Remembered<StoredCatalogMeta | null>>();
const blockedCache = new WeakMap<Db, Remembered<BlockedCatalog>>();
const factsCache = new WeakMap<
  Db,
  Map<string, Remembered<CatalogItemFacts | null>>
>();
/** A pharmacy sells a few hundred different medicines a day: plenty for every shop on a server. */
const FACTS_CACHE_MAX = 20_000;

/** Forget what was remembered (after a build, and in tests). */
export function invalidateCatalogCache(db?: Db) {
  if (!db) return;
  metaCache.delete(db);
  blockedCache.delete(db);
  factsCache.delete(db);
  deltaCache.delete(db);
}

async function currentMeta(db: Db): Promise<StoredCatalogMeta | null> {
  const hit = metaCache.get(db);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = await db
    .collection<StoredCatalogMeta>(CATALOG_COL.meta)
    .findOne({ _id: "current" });
  metaCache.set(db, { at: Date.now(), value });
  return value;
}

/** The live catalog version (null before the first build). */
export async function catalogVersion(db: Db): Promise<number | null> {
  return (await currentMeta(db))?.version ?? null;
}

/** `GET /api/catalog/manifest`, or null when no catalog has been built yet. */
export async function catalogManifest(db: Db): Promise<CatalogManifest | null> {
  const meta = await currentMeta(db);
  if (!meta) return null;
  return {
    version: meta.version,
    schema: meta.schema,
    builtAt: meta.builtAt,
    counts: meta.counts,
    chunks: meta.chunks.map((c) => ({
      url: catalogChunkPath(meta.version, c.n),
      rows: c.rows,
      sha256: c.sha256,
      bytes: c.bytes,
    })),
  };
}

/** The gzipped bytes of chunk `n` of `version` (immutable once written), or null. */
export async function catalogChunk(
  db: Db,
  version: number,
  n: number,
): Promise<{ bytes: Uint8Array; sha256: string } | null> {
  if (!Number.isSafeInteger(version) || !Number.isSafeInteger(n)) return null;
  const key = `${version}:${n}`;
  const cached = chunkCache.get(key);
  if (cached && cached.db === db) return cached.value;
  const doc = await db
    .collection<StoredCatalogChunk>(CATALOG_COL.chunks)
    .findOne({ _id: key });
  if (!doc) return null;
  const value = { bytes: new Uint8Array(doc.data.buffer), sha256: doc.sha256 };
  // A published chunk never changes: kept in memory (the last few dozen, ~100 KB each), so a
  // download wave (or a caller past the rate limit's back) costs no database read. (One of a build
  // not published yet may still be rewritten: not kept.)
  if (version <= ((await catalogVersion(db)) ?? 0))
    chunkCache.set(key, { db, value });
  if (chunkCache.size > CHUNK_CACHE_SIZE)
    chunkCache.delete(chunkCache.keys().next().value as string);
  return value;
}
const CHUNK_CACHE_SIZE = 48;
const chunkCache = new Map<
  string,
  { db: Db; value: { bytes: Uint8Array; sha256: string } }
>();

const unzip = promisify(gunzip);

/**
 * A delta is sent as one JSON answer; past this size (a server function may answer with 4.5 MB at
 * most) the device downloads the snapshot, chunk by chunk.
 */
const DELTA_MAX_BYTES = 4_000_000;

/**
 * `GET /api/catalog/delta?since=N` as JSON text: the rows that changed after version `since`, or
 * `full: true` when the device must download the snapshot. Null before the first build. The few
 * answers a version can give (one per version behind) are remembered, so many devices asking the
 * day after a build cost one read each kind.
 */
export async function catalogDelta(
  db: Db,
  since: number,
): Promise<string | null> {
  const meta = await currentMeta(db);
  if (!meta) return null;
  const { version, schema } = meta;
  // Only these can be answered with rows; the others need no read and are not worth remembering.
  const within =
    since >= 1 &&
    since < version &&
    version - since <= CATALOG_DELTA_MAX_VERSIONS;
  let answers = deltaCache.get(db);
  if (!answers || answers.version !== version) {
    answers = { version, bySince: new Map() };
    deltaCache.set(db, answers);
  }
  const known = within ? answers.bySince.get(since) : undefined;
  if (known) return known;

  const lists: CatalogChangeList[] = [];
  if (within)
    for (const doc of await db
      .collection<StoredCatalogChanges>(CATALOG_COL.changes)
      .find({ version: { $gt: since, $lte: version } })
      .toArray()) {
      const { _id, data, ...facts } = doc;
      lists.push({
        ...facts,
        ...(JSON.parse((await unzip(data.buffer)).toString("utf8")) as Pick<
          CatalogChangeList,
          "changed" | "removed"
        >),
      });
    }
  const delta = planCatalogDelta({
    since,
    live: {
      version,
      schema,
      builtAt: meta.builtAt,
      counts: meta.counts,
    },
    lists,
  });
  let text = JSON.stringify(delta);
  if (Buffer.byteLength(text) > DELTA_MAX_BYTES)
    text = JSON.stringify({
      full: true,
      version,
      schema,
      reason: "tooBig",
    } satisfies CatalogDelta);
  if (within) answers.bySince.set(since, text);
  return text;
}
const deltaCache = new WeakMap<
  Db,
  { version: number; bySince: Map<number, string> }
>();

/** A catalog item that the counter does not simply sell (plan §4.7). */
export interface BlockedItem {
  status: "banned" | "recalled";
  recallBatchKeys?: string[];
}

export interface BlockedCatalog {
  version: number | null;
  items: Map<string, BlockedItem>;
}

/**
 * The banned and recalled items of the live catalog (a handful), with its version. A sale reads a
 * shop's medicines' catalog links only when this is not empty, so a catalog without bans costs a
 * sale nothing, and a grocery sale never asks at all.
 */
export async function blockedCatalog(db: Db): Promise<BlockedCatalog> {
  const hit = blockedCache.get(db);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const docs = await db
    .collection<StoredCatalogItem>(CATALOG_COL.items)
    .find(
      { status: { $in: ["banned", "recalled"] } },
      { projection: { status: 1, recallBatchKeys: 1 } },
    )
    .toArray();
  const value: BlockedCatalog = {
    version: await catalogVersion(db),
    items: new Map(
      docs.map((d) => [
        d._id,
        {
          status: d.status as BlockedItem["status"],
          ...(d.recallBatchKeys?.length
            ? { recallBatchKeys: d.recallBatchKeys }
            : {}),
        },
      ]),
    ),
  };
  blockedCache.set(db, { at: Date.now(), value });
  return value;
}

/** What a sale line's register snapshot needs of a catalog item (plan §4.7, N14). */
export interface CatalogItemFacts {
  rx: RxClass;
  genericText: string;
}

/**
 * The class and generic of these catalog items, for the `ph` snapshot of an online sale line (the
 * same thing the device reads off its own catalog). Remembered for a minute per item, so a
 * pharmacy's sales mostly read nothing more than the shop's own records.
 */
export async function catalogItemFacts(
  db: Db,
  ids: Iterable<string>,
): Promise<Map<string, CatalogItemFacts>> {
  const now = Date.now();
  let cache = factsCache.get(db);
  if (!cache) {
    cache = new Map();
    factsCache.set(db, cache);
  }
  const out = new Map<string, CatalogItemFacts>();
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const hit = cache.get(id);
    if (hit && now - hit.at < TTL_MS) {
      if (hit.value) out.set(id, hit.value);
    } else missing.push(id);
  }
  if (missing.length === 0) return out;
  const docs = await db
    .collection<StoredCatalogItem>(CATALOG_COL.items)
    .find({ _id: { $in: missing } }, { projection: { rx: 1, genericText: 1 } })
    .toArray();
  if (cache.size + missing.length > FACTS_CACHE_MAX) cache.clear();
  const found = new Map(docs.map((d) => [d._id, d]));
  for (const id of missing) {
    const d = found.get(id);
    const value = d
      ? { rx: d.rx ?? "unknown", genericText: d.genericText ?? "" }
      : null;
    cache.set(id, { at: now, value });
    if (value) out.set(id, value);
  }
  return out;
}
