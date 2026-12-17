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
  /** Gzipped bytes downloaded for it. */
  bytes: number;
  /** Lines this device could not read (a row its version does not understand); not imported. */
  skipped?: number;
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
