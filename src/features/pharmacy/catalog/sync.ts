import type { EntityTable } from "dexie";
import type { CatalogGenericRow } from "@/db/local/types";
import { CATALOG_SCHEMA_VERSION } from "@/lib/catalog";
import { catalogWords } from "@/lib/catalog-tokens";
import {
  type CatalogChunkRow,
  type CatalogManifest,
  catalogChunkRow,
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
 *            → else download each chunk (gzipped NDJSON), check its sha256, write its rows into the
 *              staging tables and note `lastChunk`, one chunk per idle moment;
 *            → when all are in, swap staging into the live tables in ONE transaction.
 *
 * - Interrupted (closed tab, lost signal, a bad chunk)? The next run resumes after `lastChunk`.
 * - A new version while downloading? The staging is thrown away and the new one starts.
 * - Data Saver on? Nothing is downloaded until the person taps "Download now" (`force`).
 * - Phase 1C downloads the whole snapshot again on every version (about 1.5 MB gz, monthly).
 */

/** The manifest is asked at most this often, unless forced ("update now"). */
export const CATALOG_CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
/** Free space wanted before importing (the plan's 10–20 MB). */
export const CATALOG_FREE_BYTES = 20 * 1024 * 1024;
const MANIFEST_URL = "/api/catalog/manifest";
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

/** A row with its brand words (the device-only `bw` index; see DeviceCatalogItem). */
export function withBrandWords<T extends { brand: string; brandBn?: string }>(
  row: T,
): T & { bw: string[] } {
  return {
    ...row,
    bw: [
      ...new Set([
        ...catalogWords(row.brand),
        ...catalogWords(row.brandBn ?? ""),
      ]),
    ],
  };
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

/** Downloads, checks and stages chunk `n`, then notes it as done (one transaction). */
async function stageChunk(
  deps: CatalogSyncDeps,
  manifest: CatalogManifest,
  staging: StagingState,
  n: number,
): Promise<StagingState> {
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
  const next: StagingState = {
    ...staging,
    lastChunk: n,
    bytes: staging.bytes + bytes.length,
    ...(rows.skipped > 0
      ? { skipped: (staging.skipped ?? 0) + rows.skipped }
      : {}),
  };
  // A row this version cannot read is left out, never fatal (a newer build may send what an older
  // app does not know): said out loud, and counted on the catalog's state.
  if (rows.skipped > 0)
    console.warn(
      `Medicine catalog v${manifest.version} chunk ${n}: ${rows.skipped} row(s) could not be read and were left out.`,
    );
  await db.transaction(
    "rw",
    [
      db.stageItems,
      db.stageGenerics,
      db.stageCompanies,
      db.stageForms,
      db.meta,
    ],
    async () => {
      if (rows.items.length) await db.stageItems.bulkPut(rows.items as never);
      if (rows.generics.length)
        await db.stageGenerics.bulkPut(rows.generics as never);
      if (rows.companies.length)
        await db.stageCompanies.bulkPut(rows.companies as never);
      if (rows.forms.length) await db.stageForms.bulkPut(rows.forms as never);
      await db.meta.put({ key: CATALOG_META.staging, value: next });
    },
  );
  return next;
}

async function clearStaging(db: CatalogDB) {
  await db.transaction(
    "rw",
    [
      db.stageItems,
      db.stageGenerics,
      db.stageCompanies,
      db.stageForms,
      db.meta,
    ],
    async () => {
      await Promise.all([
        db.stageItems.clear(),
        db.stageGenerics.clear(),
        db.stageCompanies.clear(),
        db.stageForms.clear(),
        db.meta.delete(CATALOG_META.staging),
      ]);
    },
  );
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
 * snapshot no longer has are kept, marked retired (their names still show on old products).
 */
async function swapIn(
  deps: CatalogSyncDeps,
  manifest: CatalogManifest,
  staging: StagingState,
): Promise<CatalogState> {
  const { db } = deps;
  const referenced = [...new Set(await deps.referencedIds())];
  return db.transaction("rw", db.tables, async (): Promise<CatalogState> => {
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
    };
    await db.meta.put({ key: CATALOG_META.state, value: state });
    return state;
  });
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

    if (
      live &&
      live.version === manifest.version &&
      live.schema === manifest.schema
    ) {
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
    if (!(await hasRoom(env, Math.max(CATALOG_FREE_BYTES, bytesTotal * 12)))) {
      deps.report({ status: "noSpace" });
      return { status: "noSpace" };
    }
    // Ask the browser not to evict it under storage pressure (best effort).
    await env.persist?.().catch(() => false);

    // Resume the same version; anything else staged is thrown away.
    let staging: StagingState;
    if (
      pending &&
      pending.version === manifest.version &&
      pending.chunks === manifest.chunks.length
    )
      staging = pending;
    else {
      if (pending) await clearStaging(db);
      staging = {
        version: manifest.version,
        schema: manifest.schema,
        chunks: manifest.chunks.length,
        lastChunk: -1,
        bytes: 0,
      };
      await db.meta.put({ key: CATALOG_META.staging, value: staging });
    }

    deps.report({
      status: "downloading",
      chunksDone: staging.lastChunk + 1,
      bytesDone: staging.bytes,
    });
    for (let n = staging.lastChunk + 1; n < manifest.chunks.length; n++) {
      await deps.idle();
      staging = await stageChunk(deps, manifest, staging, n);
      deps.report({ chunksDone: n + 1, bytesDone: staging.bytes });
    }

    deps.report({ status: "swapping" });
    await deps.idle();
    const state = await swapIn(deps, manifest, staging);
    deps.report({
      status: "ready",
      version: state.version,
      target: null,
      items: state.items,
      importedAt: state.importedAt,
    });
    return { status: "updated", version: state.version, items: state.items };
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
  running = syncCatalog(options, deps).finally(() => {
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
