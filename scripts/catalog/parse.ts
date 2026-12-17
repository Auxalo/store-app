import { sha256 } from "@noble/hashes/sha2.js";
import { base32 } from "@/lib/ids";

/**
 * Text clean-up for the catalog build: brand and company names, the strength out of the raw
 * generic text ("Amoxicillin 500 mg + Clavulanic Acid 125 mg" → strength "500 mg + 125 mg",
 * generics "Amoxicillin", "Clavulanic Acid"), and the stable ids of companies and generics (a hash
 * of the normalised name, so the same name always gets the same id and no id is ever reused).
 */

/** Trimmed, single spaces. */
export const clean = (s: string | null | undefined) =>
  (s ?? "").replace(/\s+/g, " ").trim();

/** A name for comparing: lower case, letters and digits only, single spaces. */
export const nameKey = (s: string | null | undefined) =>
  clean(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}.%/]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "napa extra" → "Napa Extra" (only when the source is all lower or all upper case). */
export function tidyCase(s: string): string {
  const t = clean(s);
  if (t !== t.toUpperCase() && t !== t.toLowerCase()) return t;
  return t
    .toLowerCase()
    .replace(
      /(^|[\s(/-])(\p{L})/gu,
      (_m, sep: string, c: string) => sep + c.toUpperCase(),
    );
}

/** A short, stable id from a text: `${prefix}_` + 16 base32 characters of its sha256. */
export const stableId = (prefix: string, key: string) =>
  `${prefix}_${base32(sha256(new TextEncoder().encode(key))).slice(0, 16)}`;

const UNIT = "(mg|mcg|µg|μg|ug|gm|g|ml|iu|i\\.u\\.|units?|%|mmol|meq|l)";
const PER =
  "(ml|gm|g|tablet|tab|capsule|cap|puff|dose|actuation|drop|vial|sachet|l|amp|ampoule|5\\s*ml)";
/**
 * A number as the registry writes it: with thousands separators ("20,000", BD / Indian lakh
 * grouping "1,00,000": groups of two, the last of three), or plain with a decimal point or comma
 * ("62.5", "0,5"). A comma followed by exactly three digits is a thousands separator.
 */
const NUMBER =
  "(?:\\d{1,3}(?:,\\d{2})*(?:,\\d{3})+(?:\\.\\d+)?(?!\\d)|\\d+(?:[.,]\\d+)?)";
const THOUSANDS = /^\d{1,3}(?:,\d{2})*(?:,\d{3})+(?:\.\d+)?$/;
const STRENGTH = new RegExp(
  `(${NUMBER})\\s*${UNIT}(?![\\p{L}])(?:\\s*\\/\\s*(\\d+(?:\\.\\d+)?)?\\s*${PER}(?![\\p{L}]))?`,
  "giu",
);
const UNIT_SPELLING: Record<string, string> = {
  mg: "mg",
  mcg: "mcg",
  µg: "mcg",
  μg: "mcg",
  ug: "mcg",
  gm: "g",
  g: "g",
  ml: "ml",
  iu: "IU",
  "i.u.": "IU",
  unit: "IU",
  units: "IU",
  "%": "%",
  mmol: "mmol",
  meq: "mEq",
  l: "L",
};
const PER_SPELLING: Record<string, string> = {
  tablet: "tab",
  capsule: "cap",
  ampoule: "amp",
  gm: "g",
};

/** Pharmacopoeia and filler words that are not part of a generic's name. */
const NOT_NAME =
  /\b(bp|usp|inn|ep|ph\.?\s*eur\.?|jp|ip|eq\.?|equivalent to|as|each|contains?|per)\b/giu;
/** Water of crystallisation is not a different medicine. */
const HYDRATES =
  /\b(trihydrate|monohydrate|dihydrate|hemihydrate|anhydrous)\b/giu;

export interface ParsedGeneric {
  /** The generics, as they read ("Clavulanic Acid"). */
  generics: string[];
  /** "500 mg", "120 mg/5 ml", "500 mg + 125 mg"; "" when none is written. */
  strength: string;
}

/** A strength as the catalog writes it: "500 mg", "120 mg/5 ml", "0.5 %". */
function strengthText(m: RegExpExecArray): string {
  const num = THOUSANDS.test(m[1])
    ? m[1].replace(/,/g, "")
    : m[1].replace(",", ".");
  const unit = UNIT_SPELLING[m[2].toLowerCase()] ?? m[2];
  if (!m[4]) return `${num} ${unit}`;
  const per = m[4].toLowerCase().replace(/\s+/g, " ");
  const perUnit = PER_SPELLING[per] ?? per;
  return `${num} ${unit}/${m[3] ? `${m[3]} ` : ""}${perUnit}`;
}

/** Whether a piece of generic text names a strength. */
const hasStrength = (piece: string) => {
  STRENGTH.lastIndex = 0;
  const yes = STRENGTH.test(piece);
  STRENGTH.lastIndex = 0;
  return yes;
};

/**
 * "Amoxicillin 250 mg and Clavulanic Acid 62.5 mg", "Paracetamol 500mg, Caffeine 65mg": generics
 * listed with a comma or "and", each with its own strength, are separate generics. Split only when
 * every piece has a strength (a comma inside a name, or "20,000 IU", stays whole).
 */
function splitListed(part: string): string[] {
  const pieces = part
    .split(/\s*,\s*(?=\p{L})|\s+and\s+/iu)
    .map((p) => p.trim())
    .filter(Boolean);
  return pieces.length > 1 && pieces.every(hasStrength) ? pieces : [part];
}

/** Splits the raw generic text of a registry row into generic names and a strength. */
export function parseGeneric(raw: string | null | undefined): ParsedGeneric {
  const text = clean(raw);
  if (!text) return { generics: [], strength: "" };
  const parts = text
    .split(/\s*(?:\+|;|\s&\s|\swith\s)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap(splitListed);
  const generics: string[] = [];
  const strengths: string[] = [];
  for (const part of parts) {
    STRENGTH.lastIndex = 0;
    const found: string[] = [];
    let m: RegExpExecArray | null = STRENGTH.exec(part);
    while (m) {
      found.push(strengthText(m));
      m = STRENGTH.exec(part);
    }
    // Every strength the part names (two in one part stay two: they tell medicines apart).
    strengths.push(...found);
    const name = clean(
      part
        .replace(STRENGTH, " ")
        .replace(/\([^)]*\)/g, " ")
        .replace(NOT_NAME, " ")
        .replace(HYDRATES, " ")
        .replace(/[,:]+$/g, " "),
    ).replace(/^[\s,.-]+|[\s,.-]+$/g, "");
    if (name && /\p{L}/u.test(name)) generics.push(tidyCase(name));
  }
  return { generics: [...new Set(generics)], strength: strengths.join(" + ") };
}

/** Levenshtein distance (small strings: brand + strength), for the review queue. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    prev = cur;
  }
  return prev[b.length];
}
