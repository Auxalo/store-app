import { normalizeSearch } from "./search";

/**
 * Medicine searches that found nothing, kept on the device only (plan §4.5): the operator looks at
 * them in the catalog page to see which words the search should learn. Pure; the device stores the
 * list as one record in its catalog database.
 */
export interface CatalogMiss {
  /** The query, normalised. */
  q: string;
  /** Times it was searched. */
  n: number;
  /** The last time (ms). */
  at: number;
}

/** Queries kept, newest first. */
export const CATALOG_MISS_LOG_MAX = 200;
/** A longer query this soon after a shorter one is the same search, still being typed. */
export const CATALOG_MISS_TYPING_MS = 10_000;
const MAX_QUERY = 80;

/**
 * The log with one more miss, newest first. The same query is counted, not repeated; one typed
 * letter by letter ("xyl", "xylo", "xylom") is kept once, as last typed, and taking it back letter
 * by letter is no search at all.
 */
export function addCatalogMiss(
  log: readonly CatalogMiss[],
  query: string,
  nowMs: number,
): CatalogMiss[] {
  const q = normalizeSearch(query).slice(0, MAX_QUERY);
  if (q.length < 2) return [...log];
  const last = log[0];
  const sameMoment =
    !!last && last.q !== q && nowMs - last.at < CATALOG_MISS_TYPING_MS;
  if (sameMoment && last.q.startsWith(q)) return [...log];
  const typing = sameMoment && q.startsWith(last.q);
  const earlier = typing ? log.slice(1) : log;
  const same = earlier.find((m) => m.q === q);
  // The half-typed query had been searched before too: that earlier count stays.
  const kept =
    typing && last.n > 1 ? [{ ...last, n: last.n - 1 }, ...earlier] : earlier;
  return [
    { q, n: (same?.n ?? 0) + 1, at: nowMs },
    ...kept.filter((m) => m.q !== q),
  ].slice(0, CATALOG_MISS_LOG_MAX);
}
