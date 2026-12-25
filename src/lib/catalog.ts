/**
 * The medicine catalog: a global, read-only list of registered medicines (plan §4). The server
 * builds it (scripts/catalog/build.ts), the device downloads it into its own Dexie DB, and a shop
 * product links to a row by `catalogId` (its `pharmacyProducts/${productId}:ph` record). Pure
 * shared rules, so the build pipeline, the device and the server agree.
 */

/** Prescription classes, from the least to the most controlled (`unknown`: not classified yet). */
export const RX_CLASSES = [
  "otc",
  "unknown",
  "rx",
  "antibiotic",
  "psychotropic",
  "narcotic",
] as const;
export type RxClass = (typeof RX_CLASSES)[number];

export const isRxClass = (value: unknown): value is RxClass =>
  typeof value === "string" &&
  (RX_CLASSES as readonly string[]).includes(value);

/**
 * How strict a class is: otc 0 < unknown 1 < rx 2 < antibiotic 3 < psychotropic 4 < narcotic 5.
 * `unknown` sits just above `otc`: an unclassified medicine is never treated as plainly over the
 * counter, and anything a shop marks it as (except otc) is stricter.
 */
export const rxRank = (rx: RxClass) => RX_CLASSES.indexOf(rx);

/** The stricter of two classes (a missing one counts as nothing). */
export function stricterRx(
  a: RxClass | null | undefined,
  b: RxClass | null | undefined,
): RxClass {
  if (!a) return b ?? "unknown";
  if (!b) return a;
  return rxRank(a) >= rxRank(b) ? a : b;
}

/**
 * Whether a shop may set its own class on a catalog medicine: only one at least as strict as the
 * catalog's (otc → rx allowed, narcotic → otc refused). A medicine not in the catalog takes any.
 */
export const rxOverrideAllowed = (
  catalogRx: RxClass | null | undefined,
  storeRx: RxClass,
) => !catalogRx || rxRank(storeRx) >= rxRank(catalogRx);

/** The class that applies at the counter: the catalog's, read live, or the shop's when stricter. */
export const effectiveRx = (
  catalogRx: RxClass | null | undefined,
  storeRx: RxClass | null | undefined,
): RxClass => stricterRx(catalogRx, storeRx);

export const CATALOG_STATUSES = [
  "active",
  "suspended",
  "retired",
  "banned",
  "recalled",
] as const;
export type CatalogStatus = (typeof CATALOG_STATUSES)[number];

/** Statuses that ship to devices (retired ones too, but only while a shop product points at them). */
export const SHIPPED_STATUSES: readonly CatalogStatus[] = [
  "active",
  "suspended",
  "banned",
  "recalled",
];

export const MED_SYSTEMS = [
  "allopathic",
  "unani",
  "ayurvedic",
  "herbal",
  "homeopathic",
] as const;
export type MedSystem = (typeof MED_SYSTEMS)[number];

/**
 * The catalog row format (bump when a row changes incompatibly: devices then re-download, and an
 * app of the new format refuses a catalog built in the old one until the operator builds again).
 * New search tokens do not need it: they change every row, so the next build is a new version.
 */
export const CATALOG_SCHEMA_VERSION = 1;
/** Rows per snapshot chunk. */
export const CATALOG_CHUNK_ROWS = 2000;
/** The device's catalog database (separate from the shop's, so clearing a shop keeps it). */
export const CATALOG_DB_NAME = "hishab-med-catalog";

/** The id of a product's pharmacy record: never equal to the product id (outbox ids are shared). */
export const pharmacyProductId = (productId: string) => `${productId}:ph`;
/** The product id a pharmacy record belongs to. */
export const productIdOfPharmacy = (id: string) =>
  id.endsWith(":ph") ? id.slice(0, -3) : id;

// ---------------------------------------------------------------------------------------------
// Banned and recalled medicines at the counter (plan §4.7)

/**
 * The owner's "যাচাই করেছি, বৈধ" (checked, legal) on a banned medicine: kept on the product's
 * pharmacy record, valid only for the catalog version it was given in.
 */
export interface BannedOverride {
  /** The catalog version it was given in. */
  v: number;
  reason: string;
  by?: string;
  at?: string;
}

/** Whether an owner's override still holds (the catalog has not moved to a newer version). */
export const bannedOverrideActive = (
  override: BannedOverride | null | undefined,
  catalogVersion: number | null | undefined,
) =>
  !!override &&
  typeof catalogVersion === "number" &&
  override.v === catalogVersion;

/** What the catalog's status means for a sale line. */
export type CatalogCounterRule =
  /** Sell as usual. */
  | "ok"
  /** Sell; show an info badge (suspended or retired upstream). */
  | "info"
  /** Do not sell ("নিষিদ্ধ ওষুধ"), unless the owner's override holds. */
  | "banned"
  /** Only the batches named by the recall are blocked (FEFO skips them, like quarantined ones). */
  | "recalledBatches";

/**
 * The counter rule for a catalog status. A recall without batch keys is product-wide and blocks
 * like a ban (the owner can override it the same way).
 */
export function catalogCounterRule(
  item:
    | { status: CatalogStatus; recallBatchKeys?: readonly string[] | null }
    | null
    | undefined,
  override?: BannedOverride | null,
  catalogVersion?: number | null,
): CatalogCounterRule {
  if (!item) return "ok";
  switch (item.status) {
    case "active":
      return "ok";
    case "suspended":
    case "retired":
      return "info";
    case "recalled":
      if (item.recallBatchKeys?.length) return "recalledBatches";
      return bannedOverrideActive(override, catalogVersion) ? "ok" : "banned";
    case "banned":
      return bannedOverrideActive(override, catalogVersion) ? "ok" : "banned";
  }
}

/**
 * Whether a recall names this batch: compared as batch keys (src/lib/batches.ts batchKey), so
 * "BX-2307A" and "bx 2307a" are the same. `batchKeyOf` is passed in to keep this module light.
 */
export function batchRecalled(
  item: { status: CatalogStatus; recallBatchKeys?: readonly string[] | null },
  batchKeyValue: string,
  batchKeyOf: (batchNo: string) => string,
): boolean {
  if (item.status !== "recalled" || !item.recallBatchKeys?.length) return false;
  if (!batchKeyValue) return false;
  return item.recallBatchKeys.some((k) => batchKeyOf(k) === batchKeyValue);
}

// ---------------------------------------------------------------------------------------------
// "Add to my shop" (plan §4.6)

const join = (...parts: Array<string | null | undefined>) =>
  parts
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join(" ");

/** The name a catalog medicine gets in the shop: "{brand} {strength} {formAbbr}". */
export const medicineName = (m: {
  brand: string;
  strength?: string | null;
  formAbbr?: string | null;
}) => {
  const full = join(m.brand, m.strength, capitalise(m.formAbbr ?? ""));
  // A product name holds 120 characters: a long combination's strength (a multivitamin) is left
  // out of the name (it is still in the aliases and the catalog row).
  return full.length <= MAX_NAME
    ? full
    : join(m.brand, capitalise(m.formAbbr ?? "")).slice(0, MAX_NAME);
};
const MAX_NAME = 120;

const capitalise = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** The words it is also found by: "{generic} {strength} {company}". */
export const medicineAliases = (m: {
  generic?: string | null;
  strength?: string | null;
  company?: string | null;
}) => join(m.generic, m.strength, m.company).slice(0, 200);

/** The pack suffix a second product of the same catalog medicine shows: "(14's)". */
export const packSuffix = (stripBase: number) => `(${stripBase}'s)`;

/** The base units in a product's strip (its smallest pack), or 1 when it has none. */
export const stripBaseOf = (p: {
  packs?: ReadonlyArray<{ unit: string; base: number }> | null;
}) => p.packs?.find((l) => l.unit === "strip")?.base ?? p.packs?.[0]?.base ?? 1;

/**
 * The duplicate rule: a shop product for the same catalog medicine with the same strip size is
 * the same medicine (open it instead of adding another). A different strip size is a second
 * product (N19). Returns the existing product's id, or null.
 */
export function findDuplicateMedicine(
  catalogId: string,
  stripBase: number,
  existing: ReadonlyArray<{
    productId: string;
    catalogId: string | null;
    stripBase: number;
    replaced?: boolean;
  }>,
): string | null {
  for (const p of existing)
    if (!p.replaced && p.catalogId === catalogId && p.stripBase === stripBase)
      return p.productId;
  return null;
}

/** Whether a new product needs the pack in its name (another strip size of it is stocked). */
export const needsPackSuffix = (
  catalogId: string,
  stripBase: number,
  existing: ReadonlyArray<{ catalogId: string | null; stripBase: number }>,
) =>
  existing.some((p) => p.catalogId === catalogId && p.stripBase !== stripBase);

// ---------------------------------------------------------------------------------------------
// Rebase (plan §5.6)

/**
 * What a rebase moves: `qty` milli OLD base units out of the old product become `qty × factor`
 * milli NEW base units in the new one, at the old purchase price ÷ factor (rounded to the poisha).
 */
export function rebaseAmounts(
  oldProduct: { stock: number; purchasePrice: number },
  factor: number,
): { outQty: number; inQty: number; purchasePrice: number } {
  const f = Math.max(1, Math.floor(factor));
  return {
    outQty: oldProduct.stock,
    inQty: oldProduct.stock * f,
    purchasePrice: Math.round(oldProduct.purchasePrice / f),
  };
}

/** Movement ids of a rebase operation `id`. */
export const rebaseMovementIds = (id: string) => ({
  out: `${id}:out`,
  in: `${id}:in`,
});

// ---------------------------------------------------------------------------------------------
// Editing a medicine's pharmacy record: the same rules on the device and the server

/** Fields a shop can change from the catalog's; changing one notes it in `overrides`. */
export const PHARMACY_OVERRIDABLE = [
  "generic",
  "strength",
  "form",
  "company",
  "rxClass",
  "coldChain",
] as const;

/**
 * The `overrides` list after an edit of a linked medicine: the fields the shop changed from the
 * catalog's are added to it. Undefined when it does not change (the edit gave its own list, the
 * medicine is not in the catalog, or nothing overridable was changed).
 */
export function overridesAfter(
  changes: { overrides?: string[] } & Partial<
    Record<(typeof PHARMACY_OVERRIDABLE)[number], unknown>
  >,
  current: readonly string[] | undefined,
  catalogId: string | null | undefined,
): string[] | undefined {
  if (changes.overrides !== undefined || !catalogId) return undefined;
  const changed = PHARMACY_OVERRIDABLE.filter((k) => changes[k] !== undefined);
  if (changed.length === 0) return undefined;
  return [...new Set([...(current ?? []), ...changed])];
}

/**
 * Of a pharmacy record, what a rebased product takes over when none is given: the catalog link,
 * class, rack and the rest. Not the record's own bookkeeping, nor the owner's "checked, legal" on a
 * banned medicine (given for that product), nor the quick-add mark (it counts toward a person's
 * daily limit).
 */
export function carriedPharmacyFields(
  ph: Record<string, unknown>,
): Record<string, unknown> {
  const {
    _id,
    id,
    productId,
    storeId,
    createdAt,
    updatedAt,
    createdBy,
    deviceId,
    version,
    fieldVersions,
    deletedAt,
    syncSeq,
    bannedOk,
    quickAdd,
    ...fields
  } = ph;
  return fields;
}
