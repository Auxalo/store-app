/**
 * The pharmacy part of the offline files (plan §3.6): names and rules shared by the build (the
 * serwist route), the service worker and the page that asks for them. Pure, no DOM.
 */

/** What a page sends the service worker of a pharmacy shop, to save the pharmacy files. */
export const PRECACHE_PHARMACY_MESSAGE = { type: "precache-pharmacy" } as const;

export const isPrecachePharmacyMessage = (data: unknown): boolean =>
  !!data &&
  typeof data === "object" &&
  (data as { type?: unknown }).type === PRECACHE_PHARMACY_MESSAGE.type;

/**
 * How saving them went, as the worker answers the page:
 *  - "all": every script and page is there;
 *  - "newer": every script is, but the server already has a newer version of a page (the new
 *    version's worker saves its own);
 *  - "scripts": every script is, a page is not (yet);
 *  - "none": a script is missing, so a pharmacy screen may not open offline.
 */
export type PharmacySaveResult = "all" | "newer" | "scripts" | "none";

export const isPharmacySaveResult = (
  data: unknown,
): data is PharmacySaveResult =>
  data === "all" || data === "newer" || data === "scripts" || data === "none";

const CACHE_PREFIX = "pharmacy-";
/** The cache of one build's pharmacy files. */
export const pharmacyCacheName = (revision: string) =>
  `${CACHE_PREFIX}${revision}`;
/** A pharmacy cache of any build: this device has been a pharmacy's. */
export const isPharmacyCache = (name: string) => name.startsWith(CACHE_PREFIX);
/** A pharmacy cache of another build (deleted when a new worker takes over). */
export const isOldPharmacyCache = (name: string, revision: string) =>
  isPharmacyCache(name) && name !== pharmacyCacheName(revision);

/**
 * Splits the built files: `pharmacy` is what pharmacy screens use and nothing else does; every other
 * file stays in `core` (a file nobody claims too: dropping one could break a page offline).
 */
export function splitPrecache(input: {
  /** Every file that is saved today. */
  all: Iterable<string>;
  /** Used by a pharmacy page or a lazily loaded pharmacy module. */
  usedByPharmacy: Iterable<string>;
  /** Used by any other page or lazily loaded module. */
  usedByCore: Iterable<string>;
}): { core: string[]; pharmacy: string[] } {
  const all = [...new Set(input.all)];
  const pharmacyUse = new Set(input.usedByPharmacy);
  const coreUse = new Set(input.usedByCore);
  const only = (file: string) => pharmacyUse.has(file) && !coreUse.has(file);
  return {
    core: all.filter((file) => !only(file)),
    pharmacy: all.filter(only),
  };
}

/**
 * Throws when a split must not ship: a file in both lists, a core page's file missing from the core
 * list, or a file in neither.
 */
export function assertPrecacheSplit(input: {
  all: Iterable<string>;
  usedByCore: Iterable<string>;
  core: Iterable<string>;
  pharmacy: Iterable<string>;
}): void {
  const all = new Set(input.all);
  const core = new Set(input.core);
  const pharmacy = new Set(input.pharmacy);
  const both = [...pharmacy].filter((file) => core.has(file));
  const dropped = [...input.usedByCore].filter(
    (file) => all.has(file) && !core.has(file),
  );
  const lost = [...all].filter(
    (file) => !core.has(file) && !pharmacy.has(file),
  );
  const problems = [
    both.length ? `in both lists: ${both.join(", ")}` : "",
    dropped.length ? `core files left out: ${dropped.join(", ")}` : "",
    lost.length ? `in neither list: ${lost.join(", ")}` : "",
  ].filter(Boolean);
  if (problems.length)
    throw new Error(`Bad precache split (${problems.join("; ")})`);
}
