import { MED_FORMS } from "./med-forms";
import { normalizeSearch } from "./search";

/**
 * Search tokens of the medicine catalog (plan §4.5). The build pipeline computes each row's `tok`
 * with these functions and the device turns a query into tokens with the same ones, so the two
 * always agree. Pure and dependency-light (scripts/catalog imports it too).
 *
 * A row's tokens: brand words, generic words, the strength numbers both bare and joined to their
 * unit ("500", "500mg"), the form's abbreviation and name words ("tab", "tablet") and the company's
 * short name. A query matches a row when every query token is a prefix of one of its tokens.
 *
 * Misspelt words (plan §4.5, Phase 5): a row also carries the phonetic skeleton of its brand,
 * generic and company words ("seclo" → "~scl"), and a query that finds nothing is tried again in
 * Latin letters ("নাপা" → "napa") and then by its skeletons (planCatalogQueries). A typed word never
 * starts with "~", so the ordinary search is unchanged.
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

let formWords: Set<string> | null = null;
/** Words of the dosage forms ("tab", "tablet", "coated"): thousands of rows have each. */
function allFormWords(): Set<string> {
  if (!formWords) {
    formWords = new Set(Object.entries(FORM_WORDS).flat());
    for (const form of MED_FORMS)
      for (const w of catalogWords(`${form.abbr} ${form.name}`))
        formWords.add(w);
  }
  return formWords;
}
/** A form word gets no skeleton on a row: it would match too much and cost every device room. */
const isFormWord = (word: string) => allFormWords().has(word);
/** A query word that is (the start of) a form word is looked up as typed. */
const startsFormWord = (word: string) =>
  isFormWord(word) ||
  (word.length >= 3 && [...allFormWords()].some((w) => w.startsWith(word)));

// ---------------------------------------------------------------------------------------------
// Bangla to Latin letters, and phonetic skeletons (plan §4.5)

const BANGLA_WORD = /[\u0980-\u09ff]+/gu;

/** Bangla words for forms and units, as the tokens write them (normalised spellings). */
const BANGLA_WORDS = new Map(
  Object.entries({
    ট্যাবলেট: "tab",
    ট্যাব: "tab",
    বড়ি: "tab",
    ক্যাপসুল: "cap",
    ক্যাপ: "cap",
    সিরাপ: "syr",
    সাসপেনশন: "susp",
    ইনজেকশন: "inj",
    ড্রপ: "drop",
    ড্রপস: "drop",
    মলম: "oint",
    ক্রিম: "cream",
    জেল: "gel",
    ইনহেলার: "inh",
    সাপোজিটরি: "supp",
    মিগ্রা: "mg",
    এমজি: "mg",
    এমএল: "ml",
    মিলি: "ml",
  }).map(([bn, en]) => [normalizeSearch(bn), en]),
);

/** Letter groups, longest first; then single letters. Keys are NFC (ড় is ড + nukta). */
const BANGLA_GROUPS: ReadonlyArray<readonly [string, string]> = [
  // ্যা as in ম্যাক্স ("max"), and অ্যা as in অ্যাম্পুল ("ampule"), also written এ্যা.
  ["\u0985\u09cd\u09af\u09be", "a"],
  ["\u098f\u09cd\u09af\u09be", "a"],
  ["\u09cd\u09af\u09be", "a"],
  // ওয় as in ওয়ারফারিন ("warfarin").
  ["\u0993\u09af\u09bc", "w"],
  // ড় ঢ় য়
  ["\u09a1\u09bc", "r"],
  ["\u09a2\u09bc", "r"],
  ["\u09af\u09bc", "y"],
];
const BANGLA_LETTERS: Record<string, string> = {
  অ: "o",
  আ: "a",
  ই: "i",
  ঈ: "i",
  উ: "u",
  ঊ: "u",
  ঋ: "ri",
  এ: "e",
  ঐ: "oi",
  ও: "o",
  ঔ: "ou",
  "\u09be": "a",
  "\u09bf": "i",
  "\u09c0": "i",
  "\u09c1": "u",
  "\u09c2": "u",
  "\u09c3": "ri",
  "\u09c7": "e",
  "\u09c8": "oi",
  "\u09cb": "o",
  "\u09cc": "ou",
  ক: "k",
  খ: "kh",
  গ: "g",
  ঘ: "gh",
  ঙ: "ng",
  চ: "ch",
  ছ: "ch",
  জ: "j",
  ঝ: "jh",
  ঞ: "n",
  ট: "t",
  ঠ: "th",
  ড: "d",
  ঢ: "dh",
  ণ: "n",
  ত: "t",
  থ: "th",
  দ: "d",
  ধ: "dh",
  ন: "n",
  প: "p",
  ফ: "f",
  ব: "b",
  ভ: "v",
  ম: "m",
  য: "z",
  র: "r",
  ল: "l",
  শ: "sh",
  ষ: "sh",
  স: "s",
  হ: "h",
  ৎ: "t",
  "\u0982": "ng",
};

function latinWord(word: string): string {
  const known = BANGLA_WORDS.get(word);
  if (known) return known;
  let out = "";
  for (let i = 0; i < word.length; ) {
    const group = BANGLA_GROUPS.find(([from]) => word.startsWith(from, i));
    if (group) {
      out += group[1];
      i += group[0].length;
      continue;
    }
    // A sign with no sound of its own here (hasanta, visarga, chandrabindu) is left out.
    out += BANGLA_LETTERS[word[i]] ?? "";
    i++;
  }
  return out;
}

/**
 * A text with its Bangla words in Latin letters ("নাপা ৫০০" → "napa 500"), by a fixed letter map;
 * anything else only normalised. A consonant's unwritten vowel is left out ("সেকলো" → "seklo"):
 * nothing says whether it is spoken, and the skeleton drops vowels anyway.
 */
export const transliterateBangla = (text: string): string =>
  normalizeSearch(text ?? "").replace(BANGLA_WORD, latinWord);

/** What a skeleton token starts with (no typed word does: "~" separates words). */
export const SKELETON_MARK = "~";
/** Letters of a skeleton kept (two long words alike this far are close enough). */
const MAX_SKELETON = 16;

/**
 * How a word sounds, roughly: "seclo", "seklo" and "সেকলো" → "~scl". Spellings of one sound are made
 * one (k, q, ck → c; soft c → s; soft g → j; ph → f; v → b; z → j; x → cs), doubles collapsed, and
 * the vowels after the first letter dropped (w and y with them, and an "h" that only softens a
 * consonant). A vowel at the start only says that there is one ("a"): Bangla has no one letter for
 * the English A ("Ace" is এইস, "Alatrol" এলাট্রল), and writes E as ই as often as এ. Null for a word
 * with a digit, a word of another script, or one with fewer than two letters left: too little to go on.
 */
export function phoneticSkeleton(word: string): string | null {
  const latin = transliterateBangla(word)
    .normalize("NFD")
    .replace(/\p{M}+/gu, "");
  if (!/^[a-z]+$/.test(latin)) return null;
  const sounds = latin
    .replace(/^x/, "j")
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/g+(?=[eiy])/g, "j")
    .replace(/[kq]/g, "c")
    .replace(/x/g, "cs")
    .replace(/z/g, "j")
    .replace(/v/g, "b")
    .replace(/([^aeiouy])h+/g, "$1")
    .replace(/(.)\1+/g, "$1");
  const skeleton =
    sounds[0].replace(/[aeiou]/, "a") +
    sounds.slice(1).replace(/[aeiouwy]/g, "");
  return skeleton.length < 2
    ? null
    : SKELETON_MARK + skeleton.slice(0, MAX_SKELETON);
}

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
  const words = [...tokens];
  // A number inside a brand or generic ("Vitamin B1", "Napa 500") also matches bare.
  for (const t of words) add(withBareNumber(t));
  // Skeletons come last and only while there is room (a row holds at most MAX_ROW_TOKENS): a
  // combination of twenty-odd ingredients keeps all its real words.
  for (const t of words) {
    if (tokens.size >= MAX_ROW_TOKENS) break;
    const skeleton = isFormWord(t) ? null : phoneticSkeleton(t);
    if (skeleton) tokens.add(skeleton);
  }
  return [...tokens].sort();
}

/** Tokens a catalog row may hold (src/schemas/catalog.ts). */
export const MAX_ROW_TOKENS = 400;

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

/** How a query is read: as typed, in Latin letters, or by its sound. */
export type CatalogQueryStage = "exact" | "translit" | "phonetic";

export interface CatalogQueryPlan extends CatalogQuery {
  stage: CatalogQueryStage;
}

const sameTokens = (a: CatalogQuery, b: CatalogQuery) =>
  a.tokens.length === b.tokens.length &&
  a.tokens.every((t, i) => t === b.tokens[i]);

/**
 * The ways to look a query up, best first: as typed; for a Bangla query, in Latin letters; then by
 * phonetic skeleton. The first two are equal readings of a Bangla query (a few rows have a Bangla
 * name, most only a Latin one): look up both. By sound only when they find nothing, so a query that
 * works as typed costs and returns exactly what it did. All are matched the same way: `lead` is a
 * prefix query on `tok`, `rest` in memory (tokensMatch). A plan that would repeat the one before it
 * is left out; empty for a query too short to search.
 */
export function planCatalogQueries(query: string): CatalogQueryPlan[] {
  const exact = planCatalogQuery(query);
  if (!exact) return [];
  const plans: CatalogQueryPlan[] = [{ stage: "exact", ...exact }];
  const latin = planCatalogQuery(transliterateBangla(query));
  if (!latin) return plans;
  if (!sameTokens(latin, exact)) plans.push({ stage: "translit", ...latin });

  const tokens = [
    ...new Set(
      latin.tokens.map((t) =>
        startsFormWord(t) ? t : (phoneticSkeleton(t) ?? t),
      ),
    ),
  ];
  const skeletons = tokens.filter((t) => t.startsWith(SKELETON_MARK));
  if (skeletons.length) {
    const lead = skeletons.reduce((a, b) => (b.length > a.length ? b : a));
    plans.push({
      stage: "phonetic",
      tokens,
      lead,
      rest: tokens.filter((t) => t !== lead),
    });
  }
  return plans;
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
