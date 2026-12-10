import type { UnitCode } from "./units";

/**
 * Pack levels: a medicine is counted in its BASE unit (tablet, capsule, ampoule, bottle...) and may
 * also be sold in up to two bigger levels (a strip of 10, a box of 100). Stock, returns and reports
 * always work in base units; a sale line keeps its own unit and the `factor` (base units in one of
 * it), so `qty × factor` is what left the shelf. Pure, so the device, the server, the overlays and
 * the screens all agree.
 *
 * A product without packs (every grocery item) has one level, its unit, with factor 1: everything
 * below then works exactly as before.
 */
export interface PackLevel {
  unit: UnitCode;
  /** Whole base units in ONE of this level (≥ 2, a multiple of the level below it). */
  base: number;
  /** A box barcode adds a box, a strip barcode adds a strip. */
  barcode?: string;
}

/** A level a line can be sold in: its unit and how many base units one of it is. */
export interface Level {
  unit: UnitCode;
  base: number;
}

/** At most this many levels above the base unit (strip and box). */
export const MAX_PACK_LEVELS = 2;
/** The biggest level a product can have, in base units (keeps qty × factor far from overflow). */
export const MAX_FACTOR = 100_000;

/**
 * The price of one of a level, in poisha, from the printed MRP: `mrp` is printed for `mrpPer` base
 * units. Always rounded DOWN, so no mix of levels can ever add up to more than the printed MRP
 * (the shop gives up less than a poisha per unit instead).
 */
export const levelPrice = (mrp: number, mrpPer: number, base: number) =>
  Math.floor((mrp * base) / Math.max(1, mrpPer));

/** What a line takes from (or puts back on) the shelf, in milli BASE units. */
export const stockQty = (l: { qty: number; factor?: number | null }) =>
  l.qty * (l.factor ?? 1);

/** Every level of a product, the base unit first (factor 1), then its packs from small to big. */
export function levelsOf(p: {
  unit: UnitCode;
  packs?: readonly PackLevel[] | null;
}): Level[] {
  return [
    { unit: p.unit, base: 1 },
    ...(p.packs ?? []).map((l) => ({ unit: l.unit, base: l.base })),
  ];
}

/** The product's printed MRP, or null when it has none (every grocery item). */
export function mrpOf(p: {
  mrp?: number | null;
  mrpPer?: number | null;
}): { mrp: number; mrpPer: number } | null {
  if (typeof p.mrp !== "number" || !(p.mrp > 0)) return null;
  const mrpPer =
    typeof p.mrpPer === "number" && p.mrpPer >= 1 ? Math.floor(p.mrpPer) : 1;
  return { mrp: p.mrp, mrpPer };
}

/**
 * What one of a level is listed at: from the MRP for a product that has one, otherwise the selling
 * price (per base unit) times the level's size.
 */
export function listPriceFor(
  p: { sellingPrice: number; mrp?: number | null; mrpPer?: number | null },
  factor: number,
): number {
  const anchor = mrpOf(p);
  return anchor
    ? levelPrice(anchor.mrp, anchor.mrpPer, factor)
    : p.sellingPrice * factor;
}

/** What one of a level cost the shop (the purchase price is per base unit). */
export function costFor(p: { purchasePrice: number }, factor: number): number {
  return p.purchasePrice * factor;
}

/**
 * The selling price an MRP product keeps (per base unit), so lists and reports that read
 * `sellingPrice` keep working. Null for a product without an MRP (its selling price is typed in).
 */
export function derivedSellingPrice(p: {
  mrp?: number | null;
  mrpPer?: number | null;
}): number | null {
  const anchor = mrpOf(p);
  return anchor ? levelPrice(anchor.mrp, anchor.mrpPer, 1) : null;
}

/**
 * Whether a line's product can have levels worth showing (unit chips, a pack count): only in a
 * pharmacy, or on a line already sold in a pack. A grocery screen then never looks the product up
 * just to learn it has no packs (one request per line online, a live query per line offline).
 */
export const mayHaveLevels = (
  businessType: "retail" | "pharmacy",
  line: { factor?: number | null },
) => businessType === "pharmacy" || (line.factor ?? 1) !== 1;

/** The level a new cart line starts in: the strip when the product has one, else the base unit. */
export function defaultLevelFactor(p: {
  packs?: readonly PackLevel[] | null;
}): number {
  return p.packs?.find((l) => l.unit === "strip")?.base ?? 1;
}

/** The level of a product a factor stands for, or null when the product has no such level. */
export function levelOfFactor(
  p: { unit: UnitCode; packs?: readonly PackLevel[] | null },
  factor: number,
): Level | null {
  return levelsOf(p).find((l) => l.base === factor) ?? null;
}

/**
 * What is wrong with a product's packs, as an i18n key in the "validation" namespace, or null.
 * `baseUnit` may be unknown (an edit that only changes the packs): the check against it is then
 * left to whoever knows the product. `decimals` (when given) says how many decimals a unit allows:
 * every level must be counted in whole numbers.
 */
export function packProblem(
  baseUnit: UnitCode | undefined,
  packs?: readonly PackLevel[] | null,
  decimals?: (code: UnitCode) => number,
): string | null {
  if (!packs || packs.length === 0) return null;
  if (packs.length > MAX_PACK_LEVELS) return "packTooMany";
  const seen = new Set<string>();
  let below = 1;
  for (const level of packs) {
    if (
      !Number.isInteger(level.base) ||
      level.base < 2 ||
      level.base > MAX_FACTOR
    )
      return "packBase";
    if (level.base <= below) return "packOrder";
    if (level.base % below !== 0) return "packMultiple";
    if (level.unit === baseUnit || seen.has(level.unit)) return "packUnit";
    if (decimals && decimals(level.unit) > 0) return "packWhole";
    seen.add(level.unit);
    below = level.base;
  }
  if (baseUnit !== undefined && decimals && decimals(baseUnit) > 0)
    return "packWhole";
  return null;
}

/**
 * What is wrong with a product's MRP, as an i18n key in the "validation" namespace, or null: it is
 * printed for at most the biggest level (a box of 30 cannot print an MRP for 60 tablets).
 */
export function mrpProblem(p: {
  mrp?: number | null;
  mrpPer?: number | null;
  packs?: readonly PackLevel[] | null;
}): string | null {
  if (typeof p.mrp !== "number") return null;
  const mrpPer = p.mrpPer ?? 1;
  const largest = Math.max(1, ...(p.packs ?? []).map((l) => l.base));
  if (!Number.isInteger(mrpPer) || mrpPer < 1 || mrpPer > largest)
    return "mrpPer";
  return null;
}

/**
 * A stock quantity in the product's levels, the biggest first: 476 tablets with a strip of 10 and a
 * box of 100 read "4 box 7 strip 6 tab". Names come from `unitName` and numbers from `fmt`, so a
 * Bangla screen shows "৪ বক্স ৭ পাতা ৬ ট্যাব". A part of a base unit (milli) stays on the base unit;
 * nothing reads "0 <base unit>"; a negative stock reads "-" before it.
 */
export function formatPackQty(
  milliBase: number,
  levels: readonly Level[],
  unitName: (code: UnitCode) => string,
  fmt: (n: number) => string,
): string {
  if (milliBase < 0)
    return `-${formatPackQty(-milliBase, levels, unitName, fmt)}`;
  const baseUnit = levels.find((l) => l.base === 1)?.unit ?? levels[0]?.unit;
  const bigger = levels
    .filter((l) => l.base > 1)
    .slice()
    .sort((a, b) => b.base - a.base);
  let whole = Math.floor(milliBase / 1000);
  const part = milliBase - whole * 1000;
  const parts: string[] = [];
  for (const level of bigger) {
    const n = Math.floor(whole / level.base);
    if (n > 0) parts.push(`${fmt(n)} ${unitName(level.unit)}`);
    whole -= n * level.base;
  }
  const rest = whole * 1000 + part;
  if (rest > 0 || parts.length === 0)
    parts.push(`${fmt(rest / 1000)} ${unitName(baseUnit ?? "")}`);
  return parts.join(" ");
}

/** The MRP a sale line was priced from (1A: never a batch). */
export interface PriceRef {
  batchId: string | null;
  mrp: number;
  mrpPer: number;
}

/**
 * The most a line may be sold at per line unit: the level price of the MRP it says it was priced
 * from. Null when the line names no MRP (retail rules apply: `sale.priceOverride`).
 */
export function priceCeiling(line: {
  factor?: number;
  priceRef?: PriceRef | null;
}): number | null {
  if (!line.priceRef) return null;
  return levelPrice(line.priceRef.mrp, line.priceRef.mrpPer, line.factor ?? 1);
}

/** A line priced above the MRP it was priced from: a contradiction in the payload itself. */
export const aboveMrp = (line: {
  unitPrice: number;
  factor?: number;
  priceRef?: PriceRef | null;
}) => {
  const ceiling = priceCeiling(line);
  return ceiling !== null && line.unitPrice > ceiling;
};

/**
 * A product that already has packs or an MRP. Its form shows the pack builder in any shop (after a
 * switch back to retail too): with an MRP the selling price is worked out from it, so a plain price
 * box would be silently overruled on save.
 */
export const hasPharmacyFields = (product?: {
  packs?: readonly unknown[] | null;
  mrp?: number | null;
}) => !!product?.packs?.length || mrpOf(product ?? {}) !== null;

/**
 * The list price the server gives a sale line (per line unit), from the shop's own product record.
 * A line priced from an MRP: that MRP when it is the product's MRP now, or was its MRP until the
 * owner changed (or removed) it after the sale was rung up (an offline sale at the old MRP);
 * otherwise the current MRP. Without an MRP: the selling price times the level size. The retail
 * "old selling price" rule stays with the caller (it compares against the charged price).
 */
export function saleListPrice(
  product: {
    sellingPrice: number;
    mrp?: number | null;
    mrpPer?: number | null;
    previousMrp?: number | null;
    previousMrpPer?: number | null;
    mrpChangedAt?: string | null;
  },
  line: { factor?: number; priceRef?: PriceRef | null },
  opCreatedAt: string,
): number {
  const factor = line.factor ?? 1;
  const current = mrpOf(product);
  const ref = line.priceRef;
  // The earlier MRP counts even when the product has none now (the owner removed it after the
  // sale was rung up): selling price × level size is not the MRP level price (it rounds down per
  // tablet), so the honest offline sale would read as a price change.
  if (ref) {
    const isCurrent =
      !!current && ref.mrp === current.mrp && ref.mrpPer === current.mrpPer;
    const isPrevious =
      ref.mrp === product.previousMrp &&
      ref.mrpPer === (product.previousMrpPer ?? 1) &&
      typeof product.mrpChangedAt === "string" &&
      product.mrpChangedAt > opCreatedAt;
    if (isCurrent || isPrevious) return levelPrice(ref.mrp, ref.mrpPer, factor);
  }
  return listPriceFor(product, factor);
}
