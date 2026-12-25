/**
 * The catalog database's `meta` keys and what they hold. Kept apart from db.ts (which loads Dexie)
 * so pure code — the sale handler's catalog rules — can name them without loading a database.
 */

/** Keys in `meta`. */
export const CATALOG_META = {
  /** The live snapshot: {@link CatalogState}. */
  state: "state",
  /** A download in progress: {@link StagingState}. */
  staging: "staging",
  /** When the manifest was last asked (ms), so an app opened ten times a day asks once. */
  checkedAt: "checkedAt",
  /** Searches that found nothing on this device (src/lib/catalog-miss-log.ts, miss-log.ts). */
  misses: "misses",
} as const;

/** What the live tables hold. */
export interface CatalogState {
  version: number;
  schema: number;
  builtAt?: string;
  /** When this device finished importing it (ISO). */
  importedAt: string;
  items: number;
  generics: number;
  companies: number;
  forms: number;
  /** Gzipped bytes of the last whole snapshot downloaded (a delta leaves it as it was). */
  bytes: number;
  /** The version a delta brought this catalog from (absent after a whole download). */
  deltaFrom?: number;
  /** Lines this device could not read (a row its version does not understand); not imported. */
  skipped?: number;
  /**
   * Swapped in only after every chunk was checked to be there. An older app did not check, and two
   * tabs downloading at once could leave half a catalog: one without this mark whose counts fall
   * short of the server's is downloaded again (sync.ts fallsShort).
   */
  whole?: true;
}

/** A download in progress (resumed from `lastChunk + 1`). */
export interface StagingState {
  version: number;
  schema: number;
  chunks: number;
  /** The last chunk fully written into the staging tables; -1: none yet. */
  lastChunk: number;
  bytes: number;
  /** Lines of the chunks so far this device could not read (see CatalogState.skipped). */
  skipped?: number;
}
