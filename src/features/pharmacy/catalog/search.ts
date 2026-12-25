import type {
  CatalogCompanyRow,
  CatalogFormRow,
  CatalogItemRow,
} from "@/db/local/types";
import { medicineName } from "@/lib/catalog";
import {
  type CatalogQuery,
  type CatalogQueryPlan,
  type CatalogQueryStage,
  catalogWords,
  phoneticSkeleton,
  planCatalogQueries,
  SKELETON_MARK,
  strengthTokens,
  tokensMatch,
} from "@/lib/catalog-tokens";
import type { CatalogDB } from "./db";
import { noteCatalogMiss } from "./miss-log";

/**
 * Searching the medicine catalog on the device (plan §4.5, §8.1). The query is normalised the same
 * way the build pipeline made each row's `tok` (src/lib/catalog-tokens.ts: Bangla digits as ASCII,
 * "500 mg" as "500mg"); at least 2 characters. The most selective token (the longest alphabetic one,
 * so "500 napa" looks up "napa", not "500") is the Dexie prefix query on `*tok`; the others are
 * matched in memory. Ranked:
 *   1. in the shop with stock,
 *   2. the brand: its first word is the query's first word, then starts with it, then any brand
 *      word matches,
 *   3. brand + strength (every number typed matches the strength),
 *   4. the rest (found by the generic, the company or the form),
 * and ties go to the shorter name, then the id (so the order is the same every time).
 *
 * A Bangla search is also read in Latin letters ("নাপা" → "napa"): the rows with a Bangla name come
 * first, then those with only a Latin one. A search that finds nothing is tried again by how its
 * words sound ("seklo" → "~scl", which Seclo has too; Phase 5). Only then, so what is found is never
 * mixed with guesses. One that still finds nothing is noted for the operator (miss-log.ts).
 */

export interface CatalogShopFact {
  /** The shop has stock of it (more than nothing sellable). */
  inStock: boolean;
}

export interface CatalogSearchOptions {
  /** Most hits returned (default 30). */
  limit?: number;
  /** What the shop has of each catalog id (in the shop at all; with stock). */
  shop?: ReadonlyMap<string, CatalogShopFact>;
  /** Catalog ids to leave out (already listed above the divider as shop products). */
  exclude?: ReadonlySet<string>;
}

export interface CatalogScreenSearchOptions extends CatalogSearchOptions {
  /** Note a search that finds nothing in the miss log (default true; the benchmark does not). */
  logMisses?: boolean;
}

export interface CatalogHit {
  item: CatalogItemRow;
  form?: CatalogFormRow;
  company?: CatalogCompanyRow;
  /** "{brand} {strength} {formAbbr}", the name it gets in a shop. */
  name: string;
  inShop: boolean;
  inStock: boolean;
  /**
   * How a search found it: as typed, from Bangla letters, or only because it sounds alike
   * ("phonetic": a guess at what was meant). Absent on a row that was not searched for.
   */
  stage?: CatalogQueryStage;
}

const hasDigit = (t: string) => /\d/.test(t);
const hasLetter = (t: string) => /\p{L}/u.test(t);

/** The sort key of a row for a query: smaller sorts first. Exported for the tests. */
export function catalogRank(
  item: Pick<CatalogItemRow, "id" | "brand" | "brandBn" | "strength">,
  plan: CatalogQuery,
  shop?: CatalogShopFact,
): [number, number, number, number, string] {
  const brand = [
    ...catalogWords(item.brand),
    ...catalogWords(item.brandBn ?? ""),
  ];
  const lettered = plan.tokens.filter(hasLetter).filter((t) => !hasDigit(t));
  const first = lettered[0] ?? null;
  // A skeleton of the query is compared with how the brand's word sounds, a typed word with it as is.
  const as = (word: string, q: string) =>
    q.startsWith(SKELETON_MARK) ? (phoneticSkeleton(word) ?? "") : word;
  let brandScore = 0;
  if (first !== null && brand.length) {
    const start = as(brand[0], first);
    if (start === first) brandScore = 3;
    else if (start.startsWith(first)) brandScore = 2;
    else if (lettered.some((q) => brand.some((w) => as(w, q).startsWith(q))))
      brandScore = 1;
  }
  const numbers = plan.tokens.filter(hasDigit);
  const strength = strengthTokens(item.strength);
  const strengthScore =
    numbers.length > 0 && tokensMatch(strength, numbers) ? 1 : 0;
  const nameLength = `${item.brand} ${item.strength ?? ""}`.trim().length;
  return [
    shop?.inStock ? 0 : 1,
    -brandScore,
    brandScore > 0 ? -strengthScore : 0,
    nameLength,
    item.id,
  ];
}

const compareRank = (
  a: ReturnType<typeof catalogRank>,
  b: ReturnType<typeof catalogRank>,
) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
};

/** Whether a row is offered in search: a merged or retired row only when the shop stocks it. */
const offered = (item: CatalogItemRow, inShop: boolean) =>
  inShop || (item.status !== "retired" && !item.mergedInto);

/** Rows read and ranked in full; a broader query reads its best tiers first (see candidateRows). */
const FULL_RANK = 600;

const keysOf = async (
  db: CatalogDB,
  index: "tok" | "bw",
  prefix: string,
  exact = false,
) =>
  new Set(
    (exact
      ? await db.items.where(index).equals(prefix).primaryKeys()
      : await db.items.where(index).startsWith(prefix).primaryKeys()
    ).map(String),
  );

/**
 * The rows that can match: by index keys only (cheap) — the lead token's rows, narrowed by each
 * other token's — then read. A broad query ("na", a common generic) can match thousands: then the
 * rows that can rank highest are read first (the shop's, brand matches, exact brand words first)
 * and the rest only up to what fills the page.
 */
async function candidateRows(
  db: CatalogDB,
  plan: CatalogQuery,
  limit: number,
  shop?: ReadonlyMap<string, CatalogShopFact>,
): Promise<CatalogItemRow[]> {
  let keys = await keysOf(db, "tok", plan.lead);
  // The other tokens, the longest first (the most selective narrows the most).
  for (const token of [...plan.rest].sort((a, b) => b.length - a.length)) {
    if (keys.size <= FULL_RANK) break;
    const other = await keysOf(db, "tok", token);
    keys = new Set([...keys].filter((k) => other.has(k)));
  }
  if (keys.size <= FULL_RANK)
    return (await db.items.bulkGet([...keys])).filter(
      (r): r is CatalogItemRow => !!r,
    );

  const wanted: string[] = [];
  const take = (ids: Iterable<string>, max: number) => {
    for (const id of ids) {
      if (wanted.length >= max) return;
      if (keys.has(id)) {
        wanted.push(id);
        keys.delete(id);
      }
    }
  };
  if (shop) take(shop.keys(), FULL_RANK);
  const first = plan.tokens.find((t) => /\p{L}/u.test(t) && !/\d/.test(t));
  if (first) {
    take(await keysOf(db, "bw", first, true), FULL_RANK);
    take(await keysOf(db, "bw", first), FULL_RANK);
  }
  take(keys, Math.max(wanted.length + limit * 2, limit * 3));
  return (await db.items.bulkGet(wanted)).filter(
    (r): r is CatalogItemRow => !!r,
  );
}

/** One way of reading the query: its rows, best first, and whether it matched any at all. */
async function runPlan(
  db: CatalogDB,
  plan: CatalogQuery,
  options: CatalogSearchOptions,
): Promise<{ items: CatalogItemRow[]; matched: boolean }> {
  const limit = options.limit ?? 30;
  const candidates = await candidateRows(db, plan, limit, options.shop);
  let matched = false;
  const ranked: Array<{
    item: CatalogItemRow;
    key: ReturnType<typeof catalogRank>;
  }> = [];
  for (const item of candidates) {
    if (plan.rest.length && !tokensMatch(item.tok, plan.rest)) continue;
    // One left out because the shop's own list shows it was found all the same.
    if (options.exclude?.has(item.id)) {
      matched = true;
      continue;
    }
    const shop = options.shop?.get(item.id);
    if (!offered(item, !!shop)) continue;
    matched = true;
    ranked.push({ item, key: catalogRank(item, plan, shop) });
  }
  ranked.sort((a, b) => compareRank(a.key, b.key));
  return { items: ranked.slice(0, limit).map((r) => r.item), matched };
}

/**
 * The rows matching a query as typed, best first (without their form and company). No guesses:
 * "link my products" compares names with it.
 */
export async function findCatalogItems(
  db: CatalogDB,
  query: string,
  options: CatalogSearchOptions = {},
): Promise<CatalogItemRow[]> {
  const [exact] = planCatalogQueries(query);
  return exact ? (await runPlan(db, exact, options)).items : [];
}

interface Found {
  /** Best first, each row once. */
  rows: Array<{ item: CatalogItemRow; stage: CatalogQueryStage }>;
  /** Whether anything matched (also a row left out because the shop's own list shows it). */
  matched: boolean;
}

/** As typed and, for a Bangla query, in Latin letters; by sound when neither matches anything. */
async function lookUp(
  db: CatalogDB,
  plans: readonly CatalogQueryPlan[],
  options: CatalogSearchOptions,
): Promise<Found> {
  const isGuess = (plan: CatalogQueryPlan) => plan.stage === "phonetic";
  const run = async (some: CatalogQueryPlan[]): Promise<Found> => {
    const rows = new Map<string, Found["rows"][number]>();
    let matched = false;
    for (const plan of some) {
      const found = await runPlan(db, plan, options);
      matched ||= found.matched;
      for (const item of found.items)
        if (!rows.has(item.id)) rows.set(item.id, { item, stage: plan.stage });
    }
    return { rows: [...rows.values()].slice(0, options.limit ?? 30), matched };
  };
  const asRead = await run(plans.filter((p) => !isGuess(p)));
  return asRead.matched ? asRead : run(plans.filter(isGuess));
}

/**
 * Hits with their form and company (for a results list), each with how it was found (`stage`), and
 * whether the search is one for the miss log: no way of reading the query matches anything.
 */
export async function searchCatalogOutcome(
  db: CatalogDB,
  query: string,
  options: CatalogSearchOptions = {},
): Promise<{ hits: CatalogHit[]; missed: boolean }> {
  const plans = planCatalogQueries(query);
  if (plans.length === 0) return { hits: [], missed: false };
  const { rows, matched } = await lookUp(db, plans, options);
  const hits = await withDetails(
    db,
    rows.map((r) => r.item),
    options.shop,
  );
  return {
    hits: hits.map((hit, i) => ({ ...hit, stage: rows[i].stage })),
    missed: !matched,
  };
}

/** The hits of a search; one that finds nothing is noted in the miss log. */
export async function searchCatalog(
  db: CatalogDB,
  query: string,
  options: CatalogScreenSearchOptions = {},
): Promise<CatalogHit[]> {
  const { hits, missed } = await searchCatalogOutcome(db, query, options);
  // (A log that cannot be written never fails a search.)
  if (missed && options.logMisses !== false)
    await noteCatalogMiss(db, query).catch(() => undefined);
  return hits;
}

/**
 * The shop's own medicines a query that matches nothing as typed probably means ("seklo" → the
 * Seclo on the shelf), best first; empty when a query in Latin letters matches anything in the
 * catalog as typed. The shop's list is searched as typed only, and `exclude` keeps its medicines out
 * of the catalog's results, so without this a stocked medicine typed wrong (or in Bangla) would show
 * nowhere. `shopIds`: the catalog ids the shop's medicines point at.
 */
export async function shopGuesses(
  db: CatalogDB,
  query: string,
  shopIds: ReadonlySet<string>,
  limit = 5,
): Promise<string[]> {
  if (shopIds.size === 0) return [];
  const shop = new Map([...shopIds].map((id) => [id, { inStock: true }]));
  const plans = planCatalogQueries(query);
  const bangla = plans.some((p) => p.stage === "translit");
  // (The shop's rank first, so they are all in the page before any other.)
  const { rows } = await lookUp(db, plans, { limit, shop });
  return rows
    .filter((r) => (bangla || r.stage !== "exact") && shopIds.has(r.item.id))
    .map((r) => r.item.id);
}

/** Catalog rows with their form and company, and the name they get in a shop. */
export async function withDetails(
  db: CatalogDB,
  items: CatalogItemRow[],
  shop?: ReadonlyMap<string, CatalogShopFact>,
): Promise<CatalogHit[]> {
  if (items.length === 0) return [];
  const [forms, companies] = await Promise.all([
    db.forms.bulkGet([...new Set(items.map((i) => i.formId))]),
    db.companies.bulkGet([...new Set(items.map((i) => i.companyId))]),
  ]);
  const formById = new Map(
    forms.filter((f) => !!f).map((f) => [f.id, f] as const),
  );
  const companyById = new Map(
    companies.filter((c) => !!c).map((c) => [c.id, c] as const),
  );
  return items.map((item) => {
    const form = formById.get(item.formId);
    const fact = shop?.get(item.id);
    return {
      item,
      form,
      company: companyById.get(item.companyId),
      name: medicineName({
        brand: item.brand,
        strength: item.strength,
        formAbbr: form?.abbr,
      }),
      inShop: !!fact,
      inStock: !!fact?.inStock,
    };
  });
}

/** One catalog row with its details, or null (not downloaded yet, or not in this snapshot). */
export async function catalogItem(
  db: CatalogDB,
  id: string,
): Promise<CatalogHit | null> {
  const item = await db.items.get(id);
  if (!item) return null;
  return (await withDetails(db, [item]))[0] ?? null;
}
