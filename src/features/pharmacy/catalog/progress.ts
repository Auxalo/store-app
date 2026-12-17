import { create } from "zustand";

/**
 * Where the catalog download is (plan §4.4), for the catalog page ("ওষুধের তালিকা"), the POS
 * banner ("ওষুধের তালিকা নামানো হচ্ছে…") and the "Download now" button. Written only by
 * src/features/pharmacy/catalog/sync.ts; read with `useCatalogProgress` (or `.getState()`).
 */
export type CatalogSyncStatus =
  /** Nothing asked yet in this session. */
  | "idle"
  /** Asking the server for the manifest. */
  | "checking"
  /** Downloading and importing chunks into staging. */
  | "downloading"
  /** Swapping the finished download in (a second or two). */
  | "swapping"
  /** The live catalog is the server's current one. */
  | "ready"
  /** Waiting: Data Saver is on. `startCatalogSync({ force: true })` ("Download now") goes ahead. */
  | "paused"
  /** Not enough storage on the device. */
  | "noSpace"
  /** The last attempt failed (offline, a bad chunk); it is tried again later, resuming. */
  | "error";

export interface CatalogProgress {
  status: CatalogSyncStatus;
  /** The live catalog's version on this device (null: none downloaded yet). */
  version: number | null;
  /** The version being downloaded. */
  target: number | null;
  chunksDone: number;
  chunksTotal: number;
  bytesDone: number;
  bytesTotal: number;
  /** Live item count. */
  items: number;
  /** When the live catalog was imported (ISO). */
  importedAt: string | null;
  /** Error code of the last failure ("OFFLINE", "BAD_CHUNK", "BAD_MANIFEST", "HTTP_503", ...). */
  error: string | null;
}

export const INITIAL_CATALOG_PROGRESS: CatalogProgress = {
  status: "idle",
  version: null,
  target: null,
  chunksDone: 0,
  chunksTotal: 0,
  bytesDone: 0,
  bytesTotal: 0,
  items: 0,
  importedAt: null,
  error: null,
};

interface CatalogProgressStore extends CatalogProgress {
  patch: (changes: Partial<CatalogProgress>) => void;
  reset: () => void;
}

export const useCatalogProgress = create<CatalogProgressStore>()((set) => ({
  ...INITIAL_CATALOG_PROGRESS,
  patch: (changes) => set(changes),
  reset: () => set(INITIAL_CATALOG_PROGRESS),
}));

/** Whether search can use the catalog (a catalog has been downloaded, whatever happens next). */
export const catalogReady = (p: Pick<CatalogProgress, "version">) =>
  p.version !== null;

/** 0..1 of the download in progress (by chunks; bytes when the manifest gave them). */
export function catalogFraction(
  p: Pick<
    CatalogProgress,
    "chunksDone" | "chunksTotal" | "bytesDone" | "bytesTotal"
  >,
): number {
  if (p.bytesTotal > 0) return Math.min(1, p.bytesDone / p.bytesTotal);
  if (p.chunksTotal > 0) return Math.min(1, p.chunksDone / p.chunksTotal);
  return 0;
}
