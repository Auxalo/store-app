import * as z from "zod";
import { CATALOG_STATUSES, MED_SYSTEMS, RX_CLASSES } from "@/lib/catalog";
import { MAX_FACTOR } from "@/lib/packs";

/**
 * The medicine catalog as it travels (plan §4.2–§4.4): the manifest, and the rows of the snapshot
 * chunks (gzipped NDJSON, one JSON row per line). The build pipeline writes rows that pass these
 * schemas; the device parses every line with `catalogChunkRow` and skips a line that does not
 * (a newer pipeline may add fields: unknown keys are dropped, never refused).
 *
 * Row ids are the catalog's own (`id`, the Mongo `_id`), stable and never reused.
 */

const text = (max: number) => z.string().trim().max(max);
const catalogId = z.string().min(1).max(64);
const tokens = z.array(z.string().min(1).max(60)).max(400);

export const rxClassSchema = z.enum(RX_CLASSES);
export const catalogStatusSchema = z.enum(CATALOG_STATUSES);
export const medSystemSchema = z.enum(MED_SYSTEMS);

/** A pack size and (rarely, from the operator) MRP known for a catalog item. Mostly empty. */
export const catalogPackSchema = z.object({
  /** "10 x 10's", "100 ml". */
  label: text(60),
  /** The base unit code (src/lib/units.ts). */
  base: text(20),
  inner: z.number().int().min(1).max(MAX_FACTOR).optional(),
  outer: z.number().int().min(1).max(MAX_FACTOR).optional(),
  mrp: z.number().int().min(1).max(10_000_000_000).optional(),
  mrpPer: z.number().int().min(1).max(MAX_FACTOR).optional(),
  source: z.enum(["operator", "store"]),
  asOf: text(30),
});

export const catalogItemRowSchema = z.object({
  id: catalogId,
  v: z.number().int().min(0),
  brand: text(120).min(1),
  brandBn: text(120).optional(),
  companyId: catalogId,
  formId: catalogId,
  // Room for the registry's long combinations (a multivitamin of 20-odd ingredients, each with
  // its strength); the build checks every row against this schema before it publishes.
  strength: text(600).default(""),
  genericIds: z.array(catalogId).max(60).default([]),
  genericText: text(2000).default(""),
  dar: z
    .array(
      z.object({
        no: text(60),
        site: text(60).optional(),
        flag: text(40).optional(),
      }),
    )
    .max(20)
    .default([]),
  rx: rxClassSchema.default("unknown"),
  system: medSystemSchema.default("allopathic"),
  coldChain: z.boolean().default(false),
  status: catalogStatusSchema,
  /** A recall limited to these batch nos. (compared as batch keys). */
  recallBatchKeys: z.array(text(40)).max(200).optional(),
  mergedInto: catalogId.optional(),
  packs: z.array(catalogPackSchema).max(10).default([]),
  tok: tokens,
});
export type CatalogItemRowParsed = z.infer<typeof catalogItemRowSchema>;

export const catalogGenericRowSchema = z.object({
  id: catalogId,
  name: text(300).min(1),
  /** The class its medicines get (overrides.json), when classified. */
  rx: rxClassSchema.optional(),
  otc: z.boolean().optional(),
  antibiotic: z.boolean().optional(),
  /** A Narcotics Control Act schedule, when one applies (Phase 2; reviewed by a pharmacist + lawyer). */
  schedule: text(20).optional(),
  tok: tokens.default([]),
});

export const catalogCompanyRowSchema = z.object({
  id: catalogId,
  name: text(200).min(1),
  short: text(60).default(""),
  status: z.enum(["active", "inactive"]).default("active"),
});

export const catalogFormRowSchema = z.object({
  id: catalogId,
  name: text(80).min(1),
  nameBn: text(80).default(""),
  abbr: text(20).default(""),
  base: text(20),
  splittable: z.boolean().default(false),
});

/**
 * One line of a snapshot chunk: `t` says which table it goes into ("item", "generic", "company",
 * "form"). A chunk may mix them; the pipeline writes forms, companies and generics first.
 */
export const catalogChunkRow = z.discriminatedUnion("t", [
  catalogItemRowSchema.extend({ t: z.literal("item") }),
  catalogGenericRowSchema.extend({ t: z.literal("generic") }),
  catalogCompanyRowSchema.extend({ t: z.literal("company") }),
  catalogFormRowSchema.extend({ t: z.literal("form") }),
]);
export type CatalogChunkRow = z.infer<typeof catalogChunkRow>;
export type CatalogRowKind = CatalogChunkRow["t"];

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** `GET /api/catalog/manifest`: what the current snapshot is made of. */
export const catalogManifestSchema = z.object({
  /** Bumped by every build that changed anything. */
  version: z.number().int().min(1),
  /** The row format (src/lib/catalog.ts CATALOG_SCHEMA_VERSION). */
  schema: z.number().int().min(1),
  builtAt: z.string().max(40).optional(),
  counts: z
    .object({
      items: z.number().int().min(0),
      generics: z.number().int().min(0),
      companies: z.number().int().min(0),
      forms: z.number().int().min(0),
    })
    .partial()
    .optional(),
  chunks: z
    .array(
      z.object({
        /** Same-origin path: `/api/catalog/chunk/{version}/{n}`. */
        url: z.string().min(1).max(200),
        rows: z.number().int().min(0),
        /** Of the gzipped bytes as served. */
        sha256: sha256Hex,
        /** Gzipped size in bytes, for the progress bar and the quota check. */
        bytes: z.number().int().min(0).optional(),
      }),
    )
    .max(1000),
});
export type CatalogManifest = z.infer<typeof catalogManifestSchema>;

/** A row by its table and id. */
export const catalogRowRefSchema = z.object({
  t: z.enum(["item", "generic", "company", "form"]),
  id: catalogId,
});
export type CatalogRowRef = z.infer<typeof catalogRowRefSchema>;

/**
 * `GET /api/catalog/delta?since=N` (plan §4.3): what changed since version N, or `full: true` when
 * the device must download the snapshot (too far behind, another row format, too many rows, or a
 * version the server no longer knows). Built by src/lib/catalog-delta.ts planCatalogDelta. A delta
 * with a row this device cannot read fails as a whole: it then downloads the snapshot.
 */
export const catalogDeltaSchema = z.discriminatedUnion("full", [
  z.object({
    full: z.literal(true),
    version: z.number().int().min(1),
    schema: z.number().int().min(1),
    reason: z.enum(["tooOld", "schema", "tooBig", "unknownVersion"]),
  }),
  z.object({
    full: z.literal(false),
    /** The version the device must be on. */
    from: z.number().int().min(1),
    version: z.number().int().min(1),
    schema: z.number().int().min(1),
    builtAt: z.string().max(40).optional(),
    counts: catalogManifestSchema.shape.counts,
    changed: z.array(catalogChunkRow).max(20_000),
    removed: z.array(catalogRowRefSchema).max(20_000),
  }),
]);
export type CatalogDelta = z.infer<typeof catalogDeltaSchema>;

/** The delta endpoint's `since`: a whole number, digits only. */
export const catalogDeltaQuerySchema = z.object({
  since: z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number),
});

/** The path a device on `version` asks for its delta. */
export const catalogDeltaPath = (version: number) =>
  `/api/catalog/delta?since=${version}`;

/** The path of chunk `n` (from 0) of catalog version `version`. */
export const catalogChunkPath = (version: number, n: number) =>
  `/api/catalog/chunk/${version}/${n}`;
