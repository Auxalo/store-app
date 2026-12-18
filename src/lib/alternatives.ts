import { bnToEn } from "./numerals";

/**
 * "বিকল্প (n)" (plan §8.1, Phase 2): other medicines the shop has in stock with the same generic,
 * strength and form. Pure; the counter gathers the candidates (shop products with their pharmacy
 * record, the generic / strength / form read live from the catalog or the shop's own text).
 */

/** Text as compared: NFKC, Bangla digits as ASCII, lower-case, without spaces. */
const norm = (s: string | null | undefined) =>
  bnToEn((s ?? "").normalize("NFKC"))
    .toLowerCase()
    .replace(/\s+/g, "");

/**
 * A generic as compared: its ingredients ("Paracetamol + Caffeine", "caffeine+paracetamol"),
 * each normalised, in order, so a combination matches however it is written.
 */
export const genericKey = (generic: string | null | undefined) =>
  (generic ?? "")
    .split(/\+|,|;|\//)
    .map(norm)
    .filter(Boolean)
    .sort()
    .join("+");

/**
 * A strength as compared: "500 mg" = "500mg" = "৫০০ mg" (Bangla digits as ASCII), decimals
 * without trailing zeros ("2.50 mg" = "2.5 mg").
 */
export const strengthKey = (strength: string | null | undefined) =>
  norm(strength).replace(/(\d+\.\d*?)0+(?=\D|$)/g, (_, n: string) =>
    n.endsWith(".") ? n.slice(0, -1) : n,
  );

/** What a medicine's alternatives share. */
export interface AlternativeFacts {
  /** The generic text (the catalog's, or the shop's own). */
  generic?: string | null;
  strength?: string | null;
  /**
   * The form: the catalog form id when the medicine is in the catalog, else the shop's text. Pass
   * the same kind for both sides (a custom medicine matches others by text).
   */
  form?: string | null;
}

/** The key two medicines must share to be alternatives; null when the generic is not known. */
export function alternativeKey(m: AlternativeFacts): string | null {
  const generic = genericKey(m.generic);
  if (!generic) return null;
  return `${generic}|${strengthKey(m.strength)}|${norm(m.form)}`;
}

export interface AlternativeCandidate extends AlternativeFacts {
  productId: string;
  name: string;
  /** Milli base units that may be sold now (sellable batches + pool). */
  sellable: number;
  /** The price of the level it would be added in (poisha), for sorting and showing. */
  price: number;
  /** The cost of that level (poisha), for the margin (manager+). */
  cost?: number;
  /** Inactive, replaced or deleted products are never offered. */
  hidden?: boolean;
}

/**
 * The in-stock alternatives of `target`: the same key, not the product itself, cheapest first
 * (then by name). Empty when the target's generic is not known.
 */
export function findAlternatives<C extends AlternativeCandidate>(
  target: AlternativeFacts & { productId: string },
  candidates: Iterable<C>,
): C[] {
  const key = alternativeKey(target);
  if (!key) return [];
  const out: C[] = [];
  for (const c of candidates)
    if (
      c.productId !== target.productId &&
      !c.hidden &&
      c.sellable > 0 &&
      alternativeKey(c) === key
    )
      out.push(c);
  return out.sort(
    (a, b) => a.price - b.price || a.name.localeCompare(b.name, "en"),
  );
}

/** Most characters a sale line's note holds (src/schemas/sale.ts lineNote). */
export const LINE_NOTE_MAX = 60;

/**
 * The note on a line added in place of another medicine, printed on the receipt:
 * "Napa-র বদলে" (bn) / "instead of Napa" (en). The brand is shortened to fit.
 */
export function substituteNote(brand: string, locale: "bn" | "en"): string {
  const fixed = locale === "bn" ? "-র বদলে".length : "instead of ".length;
  const room = LINE_NOTE_MAX - fixed;
  const name = brand.trim();
  const short =
    name.length > room ? `${name.slice(0, Math.max(0, room - 1))}…` : name;
  return locale === "bn" ? `${short}-র বদলে` : `instead of ${short}`;
}
