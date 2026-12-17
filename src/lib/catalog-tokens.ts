import { normalizeSearch } from "./search";

/**
 * Search tokens of the medicine catalog (plan §4.5). The build pipeline computes each row's `tok`
 * with these functions and the device turns a query into tokens with the same ones, so the two
 * always agree. Pure and dependency-light (scripts/catalog imports it too).
 *
 * A row's tokens: brand words, generic words, the strength numbers both bare and joined to their
 * unit ("500", "500mg"), the form's abbreviation and name words ("tab", "tablet") and the company's
 * short name. A query matches a row when every query token is a prefix of one of its tokens.
 */

/** Strength units, as written in the registry, to one spelling. */
const UNIT_ALIASES: Record<string, string> = {
  mg: "mg",
  mcg: "mcg",
  µg: "mcg",
  μg: "mcg",
  ug: "mcg",
  g: "g",
  gm: "g",
  gram: "g",
  ml: "ml",
  l: "l",
  iu: "iu",
  unit: "iu",
  units: "iu",
  "%": "%",
  mmol: "mmol",
  meq: "meq",
};

const UNIT_PATTERN =
  /(\d)\s*(mg|mcg|µg|μg|ug|gm|gram|g|ml|mmol|meq|iu|units|unit|l|%)(?![\p{L}\p{N}])/gu;

/** Words that never help find a medicine. */
const STOP_WORDS = new Set([
  "and",
  "with",
  "of",
  "for",
  "in",
  "the",
  "plus",
  "w",
  "v",
]);

/**
 * Normalised catalog text: normalizeSearch (lower case, Bangla digits as ASCII, joiners out),
 * "i.u." as "iu", and every number joined to its unit ("500 mg" → "500mg", "0.5 %" → "0.5%").
 */
export function normalizeCatalogText(input: string): string {
  return normalizeSearch(input ?? "")
    .replace(/i\.u\./g, "iu")
    .replace(/(\d),(\d{3})(?!\d)/g, "$1$2")
    .replace(UNIT_PATTERN, (_m, digit: string, unit: string) => {
      return `${digit}${UNIT_ALIASES[unit] ?? unit}`;
    });
}

const NUMBER_TOKEN = /^\d+(?:\.\d+)?(?:[\p{L}%]+)?$/u;

/**
 * Words of a normalised text: letters, digits and the decimal point of a number ("12.5mg");
 * anything else separates. Single letters and stop words are dropped.
 */
export function catalogWords(input: string): string[] {
  const out: string[] = [];
  for (const raw of normalizeCatalogText(input).split(
    /[^\p{L}\p{M}\p{N}.%]+/u,
  )) {
    if (!raw) continue;
    const pieces = NUMBER_TOKEN.test(raw)
      ? [raw]
      : raw.split(/[.%]+/).filter(Boolean);
    for (const word of pieces) {
      if (STOP_WORDS.has(word)) continue;
      if (word.length < 2 && !/\d/.test(word)) continue;
      out.push(word);
    }
  }
  return out;
}

/** A strength word and its bare number: "500mg" → ["500mg", "500"]; "500" → ["500"]. */
function withBareNumber(word: string): string[] {
  const m = /^(\d+(?:\.\d+)?)[\p{L}%]+$/u.exec(word);
  return m ? [word, m[1]] : [word];
}

/** Tokens of a strength ("12.5 mg + 50 mg" → 12.5mg, 12.5, 50mg, 50). */
export function strengthTokens(strength: string | null | undefined): string[] {
  return catalogWords(strength ?? "").flatMap(withBareNumber);
}

/** Form name words written the way shops write them. */
const FORM_WORDS: Record<string, string> = {
  tablet: "tab",
  tablets: "tab",
  tabs: "tab",
  capsule: "cap",
  capsules: "cap",
  caps: "cap",
  syrup: "syr",
  suspension: "susp",
  injection: "inj",
  drops: "drop",
  ointment: "oint",
  inhaler: "inh",
  sachet: "sach",
  suppository: "supp",
  solution: "sol",
};

export interface CatalogTokenSource {
  brand: string;
  brandBn?: string | null;
  strength?: string | null;
  /** Generic names (each one of the row's generics), or its raw generic text. */
  generics?: ReadonlyArray<string | null | undefined>;
  /** The canonical form's abbreviation and name ("tab", "Film Coated Tablet"). */
  formAbbr?: string | null;
  formName?: string | null;
  /** The company's short name ("Beximco"), else its name. */
  company?: string | null;
}

/** The search tokens of a catalog item (sorted, unique). */
export function catalogTokens(src: CatalogTokenSource): string[] {
  const tokens = new Set<string>();
  const add = (words: Iterable<string>) => {
    for (const w of words) tokens.add(w);
  };
  add(catalogWords(src.brand));
  add(catalogWords(src.brandBn ?? ""));
  add(strengthTokens(src.strength));
  for (const g of src.generics ?? []) add(catalogWords(g ?? ""));
  add(catalogWords(src.formAbbr ?? ""));
  add(catalogWords(src.formName ?? ""));
  add(catalogWords(src.company ?? ""));
  // A number inside a brand or generic ("Vitamin B1", "Napa 500") also matches bare.
  for (const t of [...tokens]) add(withBareNumber(t));
  return [...tokens].sort();
}

/** The search tokens of a generic (sorted, unique). */
export function genericTokens(name: string): string[] {
  return [...new Set(catalogWords(name).flatMap(withBareNumber))].sort();
}

// ---------------------------------------------------------------------------------------------
// Queries

export interface CatalogQuery {
  /** Every token of the query (in order, unique). */
  tokens: string[];
  /** The most selective one: the Dexie `tok` prefix query uses it. */
  lead: string;
  /** The others, matched in memory. */
  rest: string[];
}

/** The shortest query searched (normalised, without spaces). */
export const MIN_CATALOG_QUERY = 2;

const isAlphabetic = (t: string) => /^[\p{L}\p{M}]+$/u.test(t);
const hasLetter = (t: string) => /[\p{L}]/u.test(t);

/**
 * A query as tokens, and which one to look up by: the longest purely alphabetic token ("napa" in
 * "500 napa"), else the longest with a letter ("500mg"), else the longest ("500"). Null for a query
 * too short to search.
 */
export function planCatalogQuery(query: string): CatalogQuery | null {
  const normalised = normalizeCatalogText(query);
  if (normalised.replace(/\s/g, "").length < MIN_CATALOG_QUERY) return null;
  const tokens = [...new Set(catalogWords(query))];
  if (!tokens.length) return null;
  const pick = (candidates: string[]) =>
    candidates.reduce<string | null>(
      (best, t) => (best === null || t.length > best.length ? t : best),
      null,
    );
  const lead =
    pick(tokens.filter(isAlphabetic)) ??
    pick(tokens.filter(hasLetter)) ??
    (pick(tokens) as string);
  return { tokens, lead, rest: tokens.filter((t) => t !== lead) };
}

/** Whether every query token is a prefix of one of a row's tokens. */
export function tokensMatch(
  rowTokens: readonly string[],
  queryTokens: readonly string[],
): boolean {
  return queryTokens.every((q) => rowTokens.some((t) => t.startsWith(q)));
}

// ---------------------------------------------------------------------------------------------
// Linking shop products to the catalog

/**
 * A key that a shop product's name and a catalog item share when they are the same medicine:
 * brand words, strength numbers (units dropped: "Napa 500" is "Napa 500 mg") and the form's
 * abbreviation, sorted. "Napa 500mg Tablet" and {brand "Napa", strength "500 mg", form "tab"} both
 * give "500 napa tab". Used by "link my products"; a match is offered, never applied unseen.
 */
export function medicineMatchKey(text: string): string {
  const words = new Set<string>();
  for (const w of catalogWords(text)) {
    const m = /^(\d+(?:\.\d+)?)[\p{L}%]+$/u.exec(w);
    words.add(m ? m[1] : (FORM_WORDS[w] ?? w));
  }
  return [...words].sort().join(" ");
}

/** The match key of a catalog item ("{brand} {strength} {formAbbr}"). */
export const catalogMatchKey = (item: {
  brand: string;
  strength?: string | null;
  formAbbr?: string | null;
}) =>
  medicineMatchKey(
    [item.brand, item.strength ?? "", item.formAbbr ?? ""].join(" "),
  );
