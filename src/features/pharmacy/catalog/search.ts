import type {
  CatalogCompanyRow,
  CatalogFormRow,
  CatalogItemRow,
} from "@/db/local/types";
import { medicineName } from "@/lib/catalog";
import {
  type CatalogQuery,
  catalogWords,
  planCatalogQuery,
  strengthTokens,
  tokensMatch,
} from "@/lib/catalog-tokens";
import type { CatalogDB } from "./db";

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

export interface CatalogHit {
  item: CatalogItemRow;
  form?: CatalogFormRow;
  company?: CatalogCompanyRow;
  /** "{brand} {strength} {formAbbr}", the name it gets in a shop. */
  name: string;
  inShop: boolean;
  inStock: boolean;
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
  let brandScore = 0;
  if (first !== null && brand.length) {
    if (brand[0] === first) brandScore = 3;
    else if (brand[0].startsWith(first)) brandScore = 2;
    else if (lettered.some((q) => brand.some((w) => w.startsWith(q))))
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

/** The rows matching a query, best first (without their form and company). */
export async function findCatalogItems(
  db: CatalogDB,
  query: string,
  options: CatalogSearchOptions = {},
): Promise<CatalogItemRow[]> {
  const plan = planCatalogQuery(query);
  if (!plan) return [];
  const limit = options.limit ?? 30;
  const candidates = await candidateRows(db, plan, limit, options.shop);
  const ranked: Array<{
    item: CatalogItemRow;
    key: ReturnType<typeof catalogRank>;
  }> = [];
  for (const item of candidates) {
    if (options.exclude?.has(item.id)) continue;
    if (plan.rest.length && !tokensMatch(item.tok, plan.rest)) continue;
    const shop = options.shop?.get(item.id);
    if (!offered(item, !!shop)) continue;
    ranked.push({ item, key: catalogRank(item, plan, shop) });
  }
  ranked.sort((a, b) => compareRank(a.key, b.key));
  return ranked.slice(0, limit).map((r) => r.item);
}

/** Hits with their form and company (for a results list). */
export async function searchCatalog(
  db: CatalogDB,
  query: string,
  options: CatalogSearchOptions = {},
): Promise<CatalogHit[]> {
  const items = await findCatalogItems(db, query, options);
  return withDetails(db, items, options.shop);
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
