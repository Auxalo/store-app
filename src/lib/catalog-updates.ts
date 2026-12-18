/**
 * Catalog changes for a medicine the shop stocks (plan §4.7 table, Phase 2). Generic, company and
 * form text and the rx class are read live (nothing to do here). A new brand name or box count
 * shows "আপডেট আছে" (update available), which the owner accepts; a new strip size cannot be
 * applied to the product (its base unit and batches would change) and says to add it as a separate
 * product. Pure: the medicine screen gathers the product, its pharmacy record and the catalog row.
 */

/** The catalog pack sizes of a row: tablets per strip (`inner`) and strips per box (`outer`). */
export interface CatalogPackFacts {
  inner?: number;
  outer?: number;
}

export interface CatalogUpdateInput {
  product: {
    name: string;
    packs?: ReadonlyArray<{ unit: string; base: number }> | null;
  };
  /** The catalog version the shop last saw (or accepted) this item in. */
  catalogSeenV?: number | null;
  item: {
    v: number;
    brand: string;
    packs?: ReadonlyArray<CatalogPackFacts> | null;
  };
}

export interface CatalogUpdate {
  /** The catalog version the badge is about; accepting stores it as `catalogSeenV`. */
  v: number;
  /** The catalog's brand is no longer in the product's name. */
  brand?: { to: string };
  /** Strips per box changed: applies to future purchases once accepted (old batches keep theirs). */
  box?: { from: number; to: number };
  /** Tablets per strip changed: "নতুন প্যাক সাইজ — আলাদা পণ্য হিসেবে যোগ করুন". */
  stripSize?: { from: number; to: number };
}

const lower = (s: string) => s.normalize("NFKC").toLowerCase();

/** The product's tablets per strip and strips per box (null: it has no such level). */
export function productPackFacts(
  packs: ReadonlyArray<{ unit: string; base: number }> | null | undefined,
): { strip: number | null; boxStrips: number | null } {
  const strip = packs?.find((l) => l.unit === "strip")?.base ?? null;
  const box = packs?.find((l) => l.unit === "box")?.base ?? null;
  return {
    strip,
    boxStrips: strip && box && box % strip === 0 ? box / strip : null,
  };
}

/**
 * What changed upstream since the shop last saw the item, or null when nothing needs showing
 * (no newer version, or nothing that matters changed). Only the first catalog pack with a size is
 * compared; a product without that level never gets that badge.
 */
export function catalogUpdateOf(
  input: CatalogUpdateInput,
): CatalogUpdate | null {
  const { product, item } = input;
  if (item.v <= (input.catalogSeenV ?? 0)) return null;
  const update: CatalogUpdate = { v: item.v };
  const brand = item.brand.trim();
  if (brand && !lower(product.name).includes(lower(brand)))
    update.brand = { to: brand };
  const pack = item.packs?.find((p) => p.inner || p.outer);
  const mine = productPackFacts(product.packs);
  if (pack?.inner && mine.strip && pack.inner !== mine.strip)
    update.stripSize = { from: mine.strip, to: pack.inner };
  else if (pack?.outer && mine.boxStrips && pack.outer !== mine.boxStrips)
    update.box = { from: mine.boxStrips, to: pack.outer };
  return update.brand || update.box || update.stripSize ? update : null;
}

/** The product's box level after accepting a box-count change (strip base × strips per box). */
export const acceptedBoxBase = (strip: number, boxStrips: number) =>
  strip * boxStrips;
