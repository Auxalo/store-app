import type { EntityTable } from "dexie";
import type { CatalogGenericRow } from "@/db/local/types";
import { CATALOG_SCHEMA_VERSION } from "@/lib/catalog";
import {
  catalogDeltaApplies,
  catalogUpdateKind,
  splitCatalogDelta,
} from "@/lib/catalog-delta";
import { catalogWords, phoneticSkeleton } from "@/lib/catalog-tokens";
import {
  type CatalogChunkRow,
  type CatalogDelta,
  type CatalogManifest,
  catalogChunkRow,
  catalogDeltaPath,
  catalogDeltaSchema,
  catalogManifestSchema,
} from "@/schemas/catalog";
import {
  CATALOG_META,
  type CatalogDB,
  type CatalogState,
  type DeviceCatalogItem,
  getCatalogDb,
  readCatalogState,
  readStagingState,
  type StagingState,
} from "./db";
import { type CatalogProgress, useCatalogProgress } from "./progress";

/**
 * Downloads the medicine catalog onto this device (plan §4.4). Pharmacy shops only: it is started
 * after login (src/auth/use-auth.tsx) and from the catalog page ("update now", "Download now").
 *
 *   manifest → is the live catalog this version? done.
 *            → a few versions behind (Phase 5)? ask for the changes since then (a delta) and write
 *              them into the live tables in ONE transaction, with the new version;
 *            → else, or when the delta cannot be used for any reason, download each chunk (gzipped
 *              NDJSON), check its sha256, write its rows into the staging tables and note
 *              `lastChunk`, one chunk per idle moment;
 *            → when all are in, swap staging into the live tables in ONE transaction.
 *
 * - Interrupted (closed tab, lost signal, a bad chunk)? The next run resumes after `lastChunk`.
 * - A new version while downloading? The staging is thrown away and the new one starts.
 * - Another tab at it too? They take turns (startCatalogSync). Where they cannot, every write checks
 *   in its own transaction that the staging is still what this run left, and the swap that it holds
 *   every chunk: the two then share one download, and half a catalog is never swapped in.
 * - Data Saver on? Nothing is downloaded until the person taps "Download now" (`force`).
 * - The whole snapshot (about 1.5 MB gz) always works; a delta only saves downloading it.
 */

/** The manifest is asked at most this often, unless forced ("update now"). */
export const CATALOG_CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
/** Free space wanted before importing (the plan's 10–20 MB). */
export const CATALOG_FREE_BYTES = 20 * 1024 * 1024;
const MANIFEST_URL = "/api/catalog/manifest";
/** Times a download starts over when another tab threw its staging away. */
const MAX_STARTS = 3;
/** Rows copied per step of the swap. */
const SWAP_PAGE = 2000;

export interface CatalogEnv {
  /** Data Saver ("Lite mode") is on. */
  saveData: boolean;
  /** navigator.storage.persist, when there is one. */
  persist?: () => Promise<boolean>;
  /** navigator.storage.estimate, when there is one. */
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
}

export interface CatalogSyncDeps {
  db: CatalogDB;
  fetch: typeof fetch;
  /** Catalog ids the shop's medicines point at: kept (as retired) when a new snapshot drops them. */
  referencedIds: () => Promise<string[]>;
  /** Waits for a quiet moment between chunks. */
  idle: () => Promise<void>;
  now: () => number;
  env: () => CatalogEnv;
  /** Progress, for the screens. */
  report: (changes: Partial<CatalogProgress>) => void;
}

export interface CatalogSyncOptions {
  /** "Download now" / "update now": past Data Saver and the twice-a-day limit. */
  force?: boolean;
}

export type CatalogSyncResult =
  | { status: "upToDate"; version: number }
  | { status: "updated"; version: number; items: number }
  | { status: "skipped" }
  | { status: "paused" }
  | { status: "noSpace" }
  | { status: "error"; error: string };

export class CatalogSyncError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The error code when the server has no catalog yet (its manifest answers 404 NO_CATALOG). */
export const NO_CATALOG = "NO_CATALOG";

/** Resolves at the next idle moment (requestIdleCallback; a short timeout where there is none, iOS). */
export function whenIdle(): Promise<void> {
  return new Promise((resolve) => {
    const g = globalThis as {
      requestIdleCallback?: (
        cb: () => void,
        options?: { timeout: number },
      ) => number;
    };
    if (typeof g.requestIdleCallback === "function")
      g.requestIdleCallback(() => resolve(), { timeout: 2000 });
    else setTimeout(resolve, 30);
  });
}

function browserEnv(): CatalogEnv {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  const connection = (
    nav as (Navigator & { connection?: { saveData?: boolean } }) | undefined
  )?.connection;
  const storage = nav?.storage;
  return {
    saveData: connection?.saveData === true,
    persist:
      typeof storage?.persist === "function"
        ? () => storage.persist()
        : undefined,
    estimate:
      typeof storage?.estimate === "function"
        ? () => storage.estimate()
        : undefined,
  };
}

/** The catalog ids this shop's medicines point at (from the device, or the server when online). */
async function shopReferencedIds(): Promise<string[]> {
  try {
    const { shopCatalogIds } = await import("@/data/pharmacy");
    return await shopCatalogIds();
  } catch {
    return [];
  }
}

export function defaultCatalogDeps(): CatalogSyncDeps {
  return {
    db: getCatalogDb(),
    fetch: (input, init) => fetch(input, init),
    referencedIds: shopReferencedIds,
    idle: whenIdle,
    now: () => Date.now(),
    env: browserEnv,
    report: (changes) => useCatalogProgress.getState().patch(changes),
  };
}

const toHex = (buffer: ArrayBuffer) =>
  [...new Uint8Array(buffer)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return toHex(
    await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
}

const isGzip = (bytes: Uint8Array) =>
  bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

/** A chunk's text (gzipped as served; plain text when a proxy already unpacked it). */
export async function chunkText(bytes: Uint8Array): Promise<string> {
  if (!isGzip(bytes)) return new TextDecoder().decode(bytes);
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

/** The rows of a chunk's text, by table. A line that does not parse is skipped, never fatal. */
export function parseChunk(text: string): {
  items: unknown[];
  generics: unknown[];
  companies: unknown[];
  forms: unknown[];
  skipped: number;
} {
  const out = {
    items: [] as unknown[],
    generics: [] as unknown[],
    companies: [] as unknown[],
    forms: [] as unknown[],
    skipped: 0,
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let json: unknown;
    try {
      json = JSON.parse(trimmed);
    } catch {
      out.skipped++;
      continue;
    }
    const parsed = catalogChunkRow.safeParse(json);
    if (!parsed.success) {
      out.skipped++;
      continue;
    }
    const { t, ...row } = parsed.data as CatalogChunkRow;
    if (t === "item") out.items.push(withBrandWords(row as never));
    else if (t === "generic") out.generics.push(row);
    else if (t === "company") out.companies.push(row);
    else out.forms.push(row);
  }
  return out;
}

/** A row with its brand words and their sounds (the device-only `bw` index; see DeviceCatalogItem). */
export function withBrandWords<T extends { brand: string; brandBn?: string }>(
  row: T,
): T & { bw: string[] } {
  const words = [
    ...catalogWords(row.brand),
    ...catalogWords(row.brandBn ?? ""),
  ];
  const sounds = words.map(phoneticSkeleton).filter((s) => s !== null);
  return { ...row, bw: [...new Set([...words, ...sounds])] };
}

async function getBytes(
  deps: CatalogSyncDeps,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  let response: Response;
  try {
    response = await deps.fetch(url, { credentials: "omit", ...init });
  } catch {
    throw new CatalogSyncError("OFFLINE");
  }
  if (!response.ok) throw new CatalogSyncError(`HTTP_${response.status}`);
  return response;
}

export async function fetchCatalogManifest(
  deps: Pick<CatalogSyncDeps, "fetch">,
): Promise<CatalogManifest> {
  const response = await getBytes(deps as CatalogSyncDeps, MANIFEST_URL, {
    cache: "no-cache",
  }).catch((error: unknown) => {
    // The server has no catalog yet (the operator has not run the first build): not a failure
    // worth retrying, just nothing to download (plan §4.3).
    if (error instanceof CatalogSyncError && error.code === "HTTP_404")
      throw new CatalogSyncError(NO_CATALOG);
    throw error;
  });
  const parsed = catalogManifestSchema.safeParse(
    await response.json().catch(() => null),
  );
  if (!parsed.success) throw new CatalogSyncError("BAD_MANIFEST");
  return parsed.data;
}

const stagingTables = (db: CatalogDB) => [
  db.stageItems,
  db.stageGenerics,
  db.stageCompanies,
  db.stageForms,
  db.meta,
];

/** Whether what is staged belongs to this manifest's download. */
const isDownloadOf = (
  staging: StagingState | null,
  manifest: CatalogManifest,
): staging is StagingState =>
  staging?.version === manifest.version &&
  staging.schema === manifest.schema &&
  staging.chunks === manifest.chunks.length;

/** The staging of this download as far as it is; anything else staged is thrown away. */
async function beginStaging(
  db: CatalogDB,
  manifest: CatalogManifest,
): Promise<StagingState> {
  return db.transaction("rw", stagingTables(db), async () => {
    const staged = await readStagingState(db);
    if (isDownloadOf(staged, manifest)) return staged;
    await clearStaging(db);
    const staging: StagingState = {
      version: manifest.version,
      schema: manifest.schema,
      chunks: manifest.chunks.length,
      lastChunk: -1,
      bytes: 0,
    };
    await db.meta.put({ key: CATALOG_META.staging, value: staging });
    return staging;
  });
}

/**
 * Downloads, checks and stages chunk `n`, then notes it as done (one transaction). Returns where
 * the staging is now: further on when another tab staged this chunk first (nothing is then written),
 * null when it was thrown away.
 */
async function stageChunk(
  deps: CatalogSyncDeps,
  manifest: CatalogManifest,
  n: number,
): Promise<StagingState | null> {
  const chunk = manifest.chunks[n];
  const response = await getBytes(deps, chunk.url);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if ((await sha256Hex(bytes)) !== chunk.sha256)
    throw new CatalogSyncError("BAD_CHUNK");
  let rows: ReturnType<typeof parseChunk>;
  try {
    rows = parseChunk(await chunkText(bytes));
  } catch {
    throw new CatalogSyncError("BAD_CHUNK");
  }
  const { db } = deps;
  // A row this version cannot read is left out, never fatal (a newer build may send what an older
  // app does not know): said out loud, and counted on the catalog's state.
  if (rows.skipped > 0)
    console.warn(
      `Medicine catalog v${manifest.version} chunk ${n}: ${rows.skipped} row(s) could not be read and were left out.`,
    );
  return db.transaction(
    "rw",
    stagingTables(db),
    async (): Promise<StagingState | null> => {
      const staging = await readStagingState(db);
      if (!isDownloadOf(staging, manifest)) return null;
      if (staging.lastChunk !== n - 1) return staging;
      const next: StagingState = {
        ...staging,
        lastChunk: n,
        bytes: staging.bytes + bytes.length,
        ...(rows.skipped > 0
          ? { skipped: (staging.skipped ?? 0) + rows.skipped }
          : {}),
      };
      if (rows.items.length) await db.stageItems.bulkPut(rows.items as never);
      if (rows.generics.length)
        await db.stageGenerics.bulkPut(rows.generics as never);
      if (rows.companies.length)
        await db.stageCompanies.bulkPut(rows.companies as never);
      if (rows.forms.length) await db.stageForms.bulkPut(rows.forms as never);
      await db.meta.put({ key: CATALOG_META.staging, value: next });
      return next;
    },
  );
}

async function clearStaging(db: CatalogDB) {
  await db.transaction("rw", stagingTables(db), async () => {
    await Promise.all([
      db.stageItems.clear(),
      db.stageGenerics.clear(),
      db.stageCompanies.clear(),
      db.stageForms.clear(),
      db.meta.delete(CATALOG_META.staging),
    ]);
  });
}

/** Copies a staging table into its live table, page by page (inside the caller's transaction). */
async function copyTable<T extends { id: string }>(
  from: EntityTable<T, "id">,
  to: EntityTable<T, "id">,
): Promise<number> {
  let last: string | null = null;
  let copied = 0;
  for (;;) {
    const page: T[] = await (last === null
      ? from.orderBy(":id").limit(SWAP_PAGE)
      : from.where(":id").above(last).limit(SWAP_PAGE)
    ).toArray();
    if (page.length === 0) break;
    await to.bulkPut(page);
    copied += page.length;
    last = page[page.length - 1].id;
    if (page.length < SWAP_PAGE) break;
  }
  return copied;
}

/**
 * The finished download becomes the live catalog, in one transaction: search sees the old catalog
 * until the moment it sees the whole new one. Rows the shop's medicines point at that the new
 * snapshot no longer has are kept, marked retired (their names still show on old products). Null,
 * and nothing written, when the staging does not hold every chunk (another tab threw it away).
 */
async function swapIn(
  deps: CatalogSyncDeps,
  manifest: CatalogManifest,
): Promise<CatalogState | null> {
  const { db } = deps;
  const referenced = [...new Set(await deps.referencedIds())];
  return db.transaction("rw", db.tables, async () => {
    const staging = await readStagingState(db);
    if (
      !isDownloadOf(staging, manifest) ||
      staging.lastChunk !== manifest.chunks.length - 1
    )
      return null;
    const old = referenced.length
      ? (await db.items.bulkGet(referenced)).filter((r) => !!r)
      : [];
    const fresh = old.length
      ? await db.stageItems.bulkGet(old.map((r) => r.id))
      : [];
    const keep = old
      .filter((_r, i) => !fresh[i])
      .map((r) => ({ ...r, status: "retired" as const }));

    await Promise.all([
      db.items.clear(),
      db.generics.clear(),
      db.companies.clear(),
      db.forms.clear(),
    ]);
    const items = await copyTable<DeviceCatalogItem>(db.stageItems, db.items);
    if (keep.length) await db.items.bulkPut(keep);
    const generics = await copyTable<CatalogGenericRow>(
      db.stageGenerics,
      db.generics,
    );
    const companies = await db.stageCompanies.toArray();
    await db.companies.bulkPut(companies);
    const forms = await db.stageForms.toArray();
    await db.forms.bulkPut(forms);

    await Promise.all([
      db.stageItems.clear(),
      db.stageGenerics.clear(),
      db.stageCompanies.clear(),
      db.stageForms.clear(),
      db.meta.delete(CATALOG_META.staging),
    ]);
    const state: CatalogState = {
      version: manifest.version,
      schema: manifest.schema,
      ...(manifest.builtAt ? { builtAt: manifest.builtAt } : {}),
      importedAt: new Date(deps.now()).toISOString(),
      items: items + keep.length,
      generics,
      companies: companies.length,
      forms: forms.length,
      bytes: staging.bytes,
      ...(staging.skipped ? { skipped: staging.skipped } : {}),
      whole: true,
    };
    await db.meta.put({ key: CATALOG_META.state, value: state });
    return state;
  });
}

/** Downloads what is missing of the snapshot and swaps it in; null when another tab got in between. */
async function downloadSnapshot(
  deps: CatalogSyncDeps,
  manifest: CatalogManifest,
): Promise<CatalogState | null> {
  let staging: StagingState | null = await beginStaging(deps.db, manifest);
  deps.report({
    status: "downloading",
    chunksDone: staging.lastChunk + 1,
    bytesDone: staging.bytes,
  });
  while (staging.lastChunk + 1 < manifest.chunks.length) {
    await deps.idle();
    staging = await stageChunk(deps, manifest, staging.lastChunk + 1);
    if (!staging) return null;
    deps.report({
      chunksDone: staging.lastChunk + 1,
      bytesDone: staging.bytes,
    });
  }
  deps.report({ status: "swapping" });
  await deps.idle();
  return swapIn(deps, manifest);
}

/**
 * Whether the live catalog has fewer rows than the server says its version has, though it was never
 * checked to be whole (see CatalogState.whole). It may have more: the shop's retired medicines.
 */
function fallsShort(live: CatalogState, manifest: CatalogManifest): boolean {
  if (live.whole) return false;
  const { counts } = manifest;
  if (live.forms === 0 && counts?.forms !== 0) return true;
  if (!counts || live.version !== manifest.version) return false;
  const missing = (["items", "generics", "companies", "forms"] as const).reduce(
    (sum, table) => sum + Math.max(0, (counts[table] ?? 0) - live[table]),
    0,
  );
  return missing > (live.skipped ?? 0);
}

/**
 * The changes since the live catalog's version, or null when they cannot be used: the server says
 * to take the whole snapshot (or is too old to know deltas), or the answer does not read, does not
 * start from this device's version or does not reach the manifest's. The whole snapshot is then
 * right. Offline, or asked to slow down, it throws: the download would fail the same way, and the
 * run is tried again later.
 */
async function fetchDelta(
  deps: CatalogSyncDeps,
  live: CatalogState,
  manifest: CatalogManifest,
): Promise<Extract<CatalogDelta, { full: false }> | null> {
  let body: unknown;
  try {
    const response = await getBytes(deps, catalogDeltaPath(live.version), {
      cache: "no-cache",
    });
    body = await response.json().catch(() => null);
  } catch (error) {
    if (
      error instanceof CatalogSyncError &&
      error.code !== "OFFLINE" &&
      error.code !== "HTTP_429"
    )
      return null;
    throw error;
  }
  const parsed = catalogDeltaSchema.safeParse(body);
  if (!parsed.success) return null;
  const delta = parsed.data;
  return catalogDeltaApplies(delta, live) && delta.version >= manifest.version
    ? delta
    : null;
}

/**
 * Writes a delta into the live tables, with the version it leads to, in one transaction: search
 * sees the catalog before it or after it, never between. Null when the catalog moved on meanwhile
 * (another tab updated it): nothing is written.
 */
async function applyDelta(
  deps: CatalogSyncDeps,
  delta: Extract<CatalogDelta, { full: false }>,
): Promise<CatalogState | null> {
  const { db } = deps;
  // Asked only when an item left the snapshot: the shop's own medicines are then kept, retired.
  const dropsItems = delta.removed.some((ref) => ref.t === "item");
  const plan = splitCatalogDelta(
    delta,
    new Set(dropsItems ? await deps.referencedIds() : []),
  );
  const putItems = plan.items.put.map((row) => withBrandWords(row));
  return db.transaction(
    "rw",
    [db.items, db.generics, db.companies, db.forms, db.meta],
    async (): Promise<CatalogState | null> => {
      const live = await readCatalogState(db);
      if (!live || !catalogDeltaApplies(delta, live)) return null;
      const retired = (await db.items.bulkGet(plan.retire))
        .filter((r) => !!r)
        .map((r) => ({ ...r, status: "retired" as const }));
      await Promise.all([
        db.items.bulkDelete(plan.items.delete),
        db.generics.bulkDelete(plan.generics.delete),
        db.companies.bulkDelete(plan.companies.delete),
        db.forms.bulkDelete(plan.forms.delete),
      ]);
      await Promise.all([
        db.items.bulkPut([...putItems, ...retired] as DeviceCatalogItem[]),
        db.generics.bulkPut(plan.generics.put as CatalogGenericRow[]),
        db.companies.bulkPut(plan.companies.put),
        db.forms.bulkPut(plan.forms.put),
      ]);
      const [items, generics, companies, forms] = await Promise.all([
        db.items.count(),
        db.generics.count(),
        db.companies.count(),
        db.forms.count(),
      ]);
      const { builtAt: _builtAt, ...rest } = live;
      const state: CatalogState = {
        ...rest,
        version: delta.version,
        schema: delta.schema,
        ...(delta.builtAt ? { builtAt: delta.builtAt } : {}),
        importedAt: new Date(deps.now()).toISOString(),
        items,
        generics,
        companies,
        forms,
        deltaFrom: delta.from,
      };
      await db.meta.put({ key: CATALOG_META.state, value: state });
      return state;
    },
  );
}

/**
 * Brings the live catalog to the manifest's version with a delta. Null when that did not work out
 * and the whole snapshot is needed.
 */
async function updateByDelta(
  deps: CatalogSyncDeps,
  live: CatalogState,
  manifest: CatalogManifest,
): Promise<CatalogSyncResult | null> {
  const delta = await fetchDelta(deps, live, manifest);
  if (!delta) return null;
  await deps.idle();
  let state: CatalogState | null;
  try {
    state = await applyDelta(deps, delta);
  } catch (error) {
    // Nothing of it was written (one transaction).
    console.warn("The medicine catalog update could not be applied:", error);
    return null;
  }
  const now = state ?? (await readCatalogState(deps.db));
  if (!now || now.version < manifest.version) return null;
  // (It brought a half catalog up to date: that stays half.)
  if (fallsShort(now, manifest)) return null;
  // A half-downloaded snapshot is of no use any more.
  if (await readStagingState(deps.db)) await clearStaging(deps.db);
  deps.report({
    status: "ready",
    version: now.version,
    target: null,
    items: now.items,
    importedAt: now.importedAt,
  });
  return state
    ? { status: "updated", version: state.version, items: state.items }
    : { status: "upToDate", version: now.version };
}

/** Whether there is room for the import (true when the browser does not say). */
async function hasRoom(env: CatalogEnv, needed: number): Promise<boolean> {
  if (!env.estimate) return true;
  try {
    const { quota, usage } = await env.estimate();
    if (typeof quota !== "number") return true;
    return quota - (usage ?? 0) >= needed;
  } catch {
    return true;
  }
}

/** The live catalog's facts, into the progress store (on start, so screens know at once). */
export async function loadCatalogProgress(
  deps: Pick<CatalogSyncDeps, "db" | "report"> = defaultCatalogDeps(),
): Promise<CatalogState | null> {
  const state = await readCatalogState(deps.db);
  deps.report({
    version: state?.version ?? null,
    items: state?.items ?? 0,
    importedAt: state?.importedAt ?? null,
  });
  return state;
}

/**
 * One run: ask the manifest (at most twice a day unless forced), and download and swap in a new
 * version when there is one. Never throws: the outcome says what happened, and the progress store
 * shows it.
 */
export async function syncCatalog(
  options: CatalogSyncOptions = {},
  partial: Partial<CatalogSyncDeps> = {},
): Promise<CatalogSyncResult> {
  const deps: CatalogSyncDeps = { ...defaultCatalogDeps(), ...partial };
  const { db } = deps;
  const live = await loadCatalogProgress(deps);
  const pending = await readStagingState(db);

  // Asked recently and nothing half-downloaded: nothing to do.
  const checkedAt = (await db.meta.get(CATALOG_META.checkedAt))?.value;
  if (
    !options.force &&
    live &&
    !pending &&
    typeof checkedAt === "number" &&
    deps.now() - checkedAt < CATALOG_CHECK_EVERY_MS
  ) {
    deps.report({ status: "ready" });
    return { status: "skipped" };
  }

  const env = deps.env();
  try {
    deps.report({ status: "checking", error: null });
    const manifest = await fetchCatalogManifest(deps);
    await db.meta.put({ key: CATALOG_META.checkedAt, value: deps.now() });

    const kind =
      live && fallsShort(live, manifest)
        ? "full"
        : catalogUpdateKind(live, manifest);
    if (live && kind === "none") {
      if (pending) await clearStaging(db);
      deps.report({ status: "ready", target: null });
      return { status: "upToDate", version: live.version };
    }
    // (A row format newer than this app is still read: unknown fields are dropped.)
    if (manifest.schema < CATALOG_SCHEMA_VERSION)
      throw new CatalogSyncError("OLD_SCHEMA");

    const bytesTotal = manifest.chunks.reduce((s, c) => s + (c.bytes ?? 0), 0);
    deps.report({
      target: manifest.version,
      chunksTotal: manifest.chunks.length,
      bytesTotal,
    });
    if (env.saveData && !options.force) {
      deps.report({ status: "paused" });
      return { status: "paused" };
    }
    if (live && kind === "delta") {
      deps.report({
        status: "downloading",
        chunksDone: 0,
        bytesDone: 0,
      });
      const updated = await updateByDelta(deps, live, manifest);
      if (updated) return updated;
    }
    if (!(await hasRoom(env, Math.max(CATALOG_FREE_BYTES, bytesTotal * 12)))) {
      deps.report({ status: "noSpace" });
      return { status: "noSpace" };
    }
    // Ask the browser not to evict it under storage pressure (best effort).
    await env.persist?.().catch(() => false);

    const ready = (state: CatalogState) =>
      deps.report({
        status: "ready",
        version: state.version,
        target: null,
        items: state.items,
        importedAt: state.importedAt,
      });
    const before = await readCatalogState(db);
    for (let start = 0; start < MAX_STARTS; start++) {
      const state = await downloadSnapshot(deps, manifest);
      if (state) {
        ready(state);
        return {
          status: "updated",
          version: state.version,
          items: state.items,
        };
      }
      // Another tab threw the staging away: because it has updated the catalog itself, or else to
      // start over, and so does this one.
      const now = await readCatalogState(db);
      if (
        now &&
        (now.version !== before?.version ||
          now.importedAt !== before.importedAt)
      ) {
        ready(now);
        return { status: "upToDate", version: now.version };
      }
    }
    throw new CatalogSyncError("BUSY");
  } catch (error) {
    const code =
      error instanceof CatalogSyncError
        ? error.code
        : error instanceof Error
          ? error.name || "ERROR"
          : "ERROR";
    deps.report({ status: "error", error: code });
    return { status: "error", error: code };
  }
}

// ---------------------------------------------------------------------------------------------
// One run at a time, and when to run

const LOCK_NAME = "hishab-catalog-sync";
/** A tab waits this long for another's run (it may be frozen in the background), then goes on. */
const LOCK_WAIT_MS = 2 * 60_000;

/**
 * One tab at a time, where the browser can say so: the second then finds the catalog up to date
 * instead of downloading it too. Without it, or when the wait was too long, the run goes ahead: the
 * checks in its transactions keep the catalog right all the same.
 */
export async function oneTabAtATime<T>(run: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: Navigator }).navigator?.locks;
  if (!locks) return run();
  let result: Promise<T> | undefined;
  const waited = new AbortController();
  const timer = setTimeout(() => waited.abort(), LOCK_WAIT_MS);
  try {
    await locks.request(LOCK_NAME, { signal: waited.signal }, async () => {
      clearTimeout(timer);
      result = run();
      await result;
    });
  } catch {
    // The wait was too long, or locks are not allowed here; a failure of the run is its own result.
  } finally {
    clearTimeout(timer);
  }
  return result ?? run();
}

let running: Promise<CatalogSyncResult> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retries = 0;
const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000];

/** Starts a run, or joins the one already running. */
export function startCatalogSync(
  options: CatalogSyncOptions = {},
  deps: Partial<CatalogSyncDeps> = {},
): Promise<CatalogSyncResult> {
  if (running) return running;
  running = oneTabAtATime(() => syncCatalog(options, deps)).finally(() => {
    running = null;
  });
  void running.then((result) => {
    if (result.status !== "error") {
      retries = 0;
      return;
    }
    // No catalog on the server yet: asked again at the next page load, not on a timer.
    if (result.error === NO_CATALOG) return;
    // A failed run tries again a little later (it resumes where it stopped).
    if (retryTimer || retries >= RETRY_MS.length) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retries++;
      void startCatalogSync({}, deps);
    }, RETRY_MS[retries]);
  });
  return running;
}

/**
 * After login on a pharmacy shop: check the catalog at the next quiet moment (never on the way of
 * the first screen). A grocery shop never calls this, so it never downloads anything.
 */
let scheduled = false;
/** Scheduled, and the quiet moment has not come yet (the banner shows it as on its way). */
let waiting = false;
export function scheduleCatalogSync(): void {
  // Once per page load (every screen that asks who is signed in calls this).
  if (scheduled) return;
  scheduled = true;
  waiting = true;
  void whenIdle().then(() => {
    waiting = false;
    return startCatalogSync();
  });
  // The by-hand benchmark on a phone (bench.md), loaded only when called.
  if (typeof window !== "undefined")
    (window as { hishabCatalogBench?: unknown }).hishabCatalogBench = (
      queries?: string[],
      rounds?: number,
    ) => import("./bench").then((m) => m.benchCatalogSearch(queries, rounds));
}

/** A run is going, or about to start (scheduled for the next quiet moment). */
export function catalogSyncUnderway(): boolean {
  return running !== null || waiting;
}

/** For tests: forget the run in progress and the retry timer. */
export function resetCatalogSyncForTests() {
  running = null;
  scheduled = false;
  waiting = false;
  retries = 0;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}
