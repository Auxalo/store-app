import { createHash, getRandomValues } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Binary, type Db } from "mongodb";
import {
  CATALOG_CHUNK_ROWS,
  CATALOG_SCHEMA_VERSION,
  type CatalogStatus,
  isRxClass,
  MED_SYSTEMS,
  type MedSystem,
  type RxClass,
  SHIPPED_STATUSES,
} from "@/lib/catalog";
import {
  CATALOG_DELTA_MAX_VERSIONS,
  catalogChangeList,
} from "@/lib/catalog-delta";
import { catalogTokens, genericTokens } from "@/lib/catalog-tokens";
import { base32 } from "@/lib/ids";
import { catalogChunkRow } from "@/schemas/catalog";
import {
  CATALOG_COL,
  invalidateCatalogCache,
  type StoredCatalogChanges,
  type StoredCatalogChunk,
  type StoredCatalogItem,
  type StoredCatalogMeta,
} from "@/server/catalog/store";
import { canonicalForms, mapForm } from "./forms";
import type { RawRecord } from "./ocl";
import { Classifier, type ItemOverride, type Overrides } from "./overrides";
import {
  clean,
  levenshtein,
  nameKey,
  parseGeneric,
  stableId,
  tidyCase,
} from "./parse";

/**
 * The catalog build (plan §4.2): registry rows in, a new catalog version out.
 *
 *  1. Keep what the registry said (`medCatalogRaw`).
 *  2. Normalise: names, the company, the canonical form (scripts/catalog/forms.ts), generics and
 *     strength out of the generic text (parse.ts). Rows of one brand + strength + form + company
 *     are one item, with all their DAR numbers.
 *  3. Match the items of earlier builds: an operator-approved match (overrides `matches`), else the
 *     same brand + strength + form + company, else the same DAR + brand + strength + form. Fuzzy
 *     matches are NEVER applied: a new row that nearly matches an old one of the same company
 *     (Levenshtein ≤ 2 on brand + strength) goes into the review queue (`medCatalogReview`).
 *     Old rows nothing matched are retired, never deleted; ids are never reused (new ids are
 *     ULID-like: time + random).
 *  4. Apply overrides (classes, statuses, packs, ...), compute the search tokens.
 *  5. When anything changed: bump the version and write the snapshot chunks (2,000 rows each,
 *     gzipped NDJSON, sha256 of the gzipped bytes) and what changed since the version before (its
 *     change list, `medCatalogChanges`: GET /api/catalog/delta), then switch the manifest to it.
 */

/** The meta document that says a build is under way (see buildCatalog, step 5). */
const BUILDING = "building";

export interface BuildOptions {
  now?: Date;
  /** Write a new version even when nothing changed. */
  force?: boolean;
  /**
   * Work everything out and report it, write nothing (a partial fetch, `--max-pages`, is always a
   * dry run: it would retire every item it did not see).
   */
  dryRun?: boolean;
  /**
   * Retiring more than this share of the live items in one build is refused (a registry fetch cut
   * short looks exactly like that), unless `allowMassRetire`. Default 5%, and never fewer than
   * `massRetireMin` (50) rows.
   */
  massRetireShare?: number;
  massRetireMin?: number;
  allowMassRetire?: boolean;
  chunkRows?: number;
  /** Versions of chunks kept (devices in the middle of a download). */
  keepVersions?: number;
  log?: (line: string) => void;
}

export interface BuildReport {
  version: number;
  /** False: nothing changed, no new version was written. */
  changed: boolean;
  /** A dry run: nothing was written (`version` is the one it would have published). */
  dryRun?: boolean;
  added: number;
  updated: number;
  unchanged: number;
  retired: number;
  /** Near misses queued for the operator. */
  review: number;
  /** Raw dosage-form names that fell back to "other" (with how many rows). */
  unmappedForms: Record<string, number>;
  counts: { items: number; generics: number; companies: number; forms: number };
  chunks: number;
  /** Items shipped in the snapshot. */
  shipped: number;
  /** What a device on the version before downloads as a delta (missing: the whole snapshot). */
  delta?: { changed: number; removed: number };
}

/** A ULID-like id: 48 bits of time and 80 random bits, 26 base32 characters (never reused). */
export function catalogItemId(now: number): string {
  const bytes = new Uint8Array(16);
  let t = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = t % 256;
    t = Math.floor(t / 256);
  }
  getRandomValues(bytes.subarray(6));
  return base32(bytes).slice(0, 26);
}

const sha256Hex = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

interface Candidate {
  rawKeys: string[];
  brand: string;
  company: string;
  companyId: string;
  formId: string;
  strength: string;
  generics: string[];
  genericIds: string[];
  dar: Array<{ no: string; flag?: string }>;
  retired: boolean;
  system: MedSystem;
  looseKey: string;
  matchKey: string;
}

/** The snapshot of a published version, line by line; null when a chunk of it is gone. */
async function snapshotLines(
  db: Db,
  meta: StoredCatalogMeta,
): Promise<string[] | null> {
  const chunks = await db
    .collection<StoredCatalogChunk>(CATALOG_COL.chunks)
    .find({ version: meta.version })
    .sort({ n: 1 })
    .toArray();
  if (chunks.length !== meta.chunks.length) return null;
  return chunks.flatMap((c) =>
    gunzipSync(c.data.buffer).toString("utf8").trim().split("\n"),
  );
}

/** What a device gets of an item (the snapshot row, without `t`). */
type ItemRow = Omit<
  StoredCatalogItem,
  "_id" | "matchKey" | "looseKey" | "rawKeys" | "hash" | "updatedAt"
> & { id: string };

function itemRow(doc: StoredCatalogItem): ItemRow {
  return {
    id: doc._id,
    v: doc.v,
    brand: doc.brand,
    ...(doc.brandBn ? { brandBn: doc.brandBn } : {}),
    companyId: doc.companyId,
    formId: doc.formId,
    strength: doc.strength,
    genericIds: doc.genericIds,
    genericText: doc.genericText,
    dar: doc.dar,
    rx: doc.rx,
    system: doc.system,
    coldChain: doc.coldChain,
    status: doc.status,
    ...(doc.recallBatchKeys?.length
      ? { recallBatchKeys: doc.recallBatchKeys }
      : {}),
    ...(doc.mergedInto ? { mergedInto: doc.mergedInto } : {}),
    packs: doc.packs,
    tok: doc.tok,
  };
}

/** The hash of what ships (the version it changed in excluded). */
const rowHash = (row: ItemRow) => {
  const { v: _v, ...rest } = row;
  return sha256Hex(JSON.stringify(rest));
};

const isColdChain = (generics: string[], formId: string) =>
  formId === "cartridge" ||
  formId === "pen" ||
  generics.some((g) => /\b(insulin|vaccine|toxoid|immunoglobulin)\b/i.test(g));

const systemOf = (raw?: string): MedSystem =>
  (MED_SYSTEMS as readonly string[]).includes(raw ?? "")
    ? (raw as MedSystem)
    : "allopathic";

export async function buildCatalog(
  db: Db,
  raws: RawRecord[],
  overrides: Overrides,
  options: BuildOptions = {},
): Promise<BuildReport> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const log = options.log ?? (() => {});
  const chunkRows = options.chunkRows ?? CATALOG_CHUNK_ROWS;
  const classifier = new Classifier(overrides);

  const meta = await db
    .collection<StoredCatalogMeta>(CATALOG_COL.meta)
    .findOne({ _id: "current" });
  const version = (meta?.version ?? 0) + 1;

  // A build that wrote some of its tables and then stopped (a crash, a lost connection) before it
  // switched the manifest: what it wrote is not published yet, so this build must publish whatever
  // it finds, even if the tables already look like its own result.
  const building = await db
    .collection<{ _id: string; version: number }>(CATALOG_COL.meta)
    .findOne({ _id: BUILDING });

  // 1. What the registry said (kept in step 5, with everything else this build writes).
  const unique = new Map<string, RawRecord>();
  for (const r of raws) if (r.key && r.brand) unique.set(r.key, r);

  // 2. Normalise and group (one item per brand + strength + form + company).
  const shortNames = new Map<string, string>();
  for (const [name, c] of Object.entries(overrides.companies ?? {}))
    if (c.short) shortNames.set(nameKey(name), c.short);
  const companies = new Map<string, { name: string; short: string }>();
  const generics = new Map<string, string>();
  const unmappedForms: Record<string, number> = {};
  const candidates = new Map<string, Candidate>();
  for (const r of unique.values()) {
    const company = tidyCase(r.company) || "Unknown";
    const companyId = stableId("c", nameKey(company));
    if (!companies.has(companyId))
      companies.set(companyId, {
        name: company,
        short: shortNames.get(nameKey(company)) ?? "",
      });
    const form = mapForm(r.dosageForm, overrides.forms);
    if (!form.known) {
      const k = clean(r.dosageForm) || "(none)";
      unmappedForms[k] = (unmappedForms[k] ?? 0) + 1;
    }
    const parsed = parseGeneric(r.genericRaw);
    const names = parsed.generics.length
      ? parsed.generics
      : (r.ingredients ?? []).map(tidyCase);
    const genericIds = names.map((g) => {
      const id = stableId("g", nameKey(g));
      if (!generics.has(id)) generics.set(id, g);
      return id;
    });
    const brand = tidyCase(r.brand);
    const matchKey = `${nameKey(brand)}|${nameKey(parsed.strength)}|${form.id}`;
    const looseKey = `${matchKey}|${companyId}`;
    const dar = r.dar
      ? [{ no: r.dar, ...(r.darFlag ? { flag: r.darFlag } : {}) }]
      : [];
    const existing = candidates.get(looseKey);
    if (existing) {
      existing.rawKeys.push(r.key);
      for (const d of dar)
        if (!existing.dar.some((x) => x.no === d.no)) existing.dar.push(d);
      // An item is retired only when every row of it is.
      existing.retired = existing.retired && !!r.retired;
      continue;
    }
    candidates.set(looseKey, {
      rawKeys: [r.key],
      brand,
      company,
      companyId,
      formId: form.id,
      strength: parsed.strength,
      generics: names,
      genericIds,
      dar,
      retired: !!r.retired,
      system: systemOf(r.system),
      looseKey,
      matchKey,
    });
  }

  // 3. Match earlier items.
  const itemsCol = db.collection<StoredCatalogItem>(CATALOG_COL.items);
  const old = await itemsCol.find({}).toArray();
  const byId = new Map(old.map((d) => [d._id, d]));
  const byLoose = new Map<string, StoredCatalogItem>();
  const byDar = new Map<string, StoredCatalogItem[]>();
  for (const d of old) {
    const prev = byLoose.get(d.looseKey);
    // The live one wins over a retired twin.
    if (!prev || (prev.status === "retired" && d.status !== "retired"))
      byLoose.set(d.looseKey, d);
    for (const x of d.dar)
      byDar.set(nameKey(x.no), [...(byDar.get(nameKey(x.no)) ?? []), d]);
  }
  const taken = new Set<string>();
  const assigned = new Map<Candidate, StoredCatalogItem | null>();
  const sorted = [...candidates.values()].sort((a, b) =>
    a.looseKey < b.looseKey ? -1 : 1,
  );
  for (const c of sorted) {
    const approved = c.rawKeys
      .map((k) => overrides.matches?.[k])
      .find((id): id is string => !!id && byId.has(id) && !taken.has(id));
    let found: StoredCatalogItem | undefined = approved
      ? byId.get(approved)
      : undefined;
    if (!found) {
      const loose = byLoose.get(c.looseKey);
      if (loose && !taken.has(loose._id)) found = loose;
    }
    if (!found)
      for (const d of c.dar) {
        const hit = (byDar.get(nameKey(d.no)) ?? []).find(
          (x) => x.matchKey === c.matchKey && !taken.has(x._id),
        );
        if (hit) {
          found = hit;
          break;
        }
      }
    if (found) taken.add(found._id);
    assigned.set(c, found ?? null);
  }

  // Near misses: a new item and an old one of the same company that nothing matched.
  const orphans = old.filter((d) => !taken.has(d._id) && !d.mergedInto);
  const levKey = (brand: string, strength: string) =>
    `${nameKey(brand)} ${nameKey(strength)}`;

  // 4. The rows, with overrides and tokens.
  const formsById = new Map(canonicalForms().map((f) => [f._id, f]));
  const overrideOf = (id: string, c?: Candidate): ItemOverride | undefined => {
    const items = overrides.items ?? {};
    if (items[id]) return items[id];
    if (!c) return undefined;
    for (const d of c.dar)
      if (items[`dar:${d.no}`]) return items[`dar:${d.no}`];
    for (const k of c.rawKeys) if (items[`raw:${k}`]) return items[`raw:${k}`];
    return undefined;
  };

  const next: StoredCatalogItem[] = [];
  const review: Array<Record<string, unknown>> = [];
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  let retired = 0;
  for (const c of sorted) {
    const before = assigned.get(c) ?? null;
    const id = before?._id ?? catalogItemId(now.getTime());
    if (!before) {
      for (const o of orphans) {
        if (o.companyId !== c.companyId || o.status === "retired") continue;
        const distance = levenshtein(
          levKey(c.brand, c.strength),
          levKey(o.brand, o.strength),
        );
        if (distance <= 2)
          review.push({
            _id: `${version}:${id}:${o._id}`,
            kind: "nearMiss",
            status: "open",
            version,
            newId: id,
            rawKeys: c.rawKeys,
            candidate: {
              brand: c.brand,
              strength: c.strength,
              formId: c.formId,
              companyId: c.companyId,
              dar: c.dar.map((d) => d.no),
            },
            existingId: o._id,
            existing: {
              brand: o.brand,
              strength: o.strength,
              formId: o.formId,
              status: o.status,
            },
            distance,
            hint: `Same medicine? Add "matches": {"${c.rawKeys[0]}": "${o._id}"} to overrides.json and build again.`,
            at: nowIso,
          });
      }
    }
    const o = overrideOf(id, c);
    const form = formsById.get(c.formId);
    const companyShort = companies.get(c.companyId)?.short;
    const classified = classifier.itemClass(c.generics, c.formId);
    const rx: RxClass = o?.rx && isRxClass(o.rx) ? o.rx : classified;
    const status: CatalogStatus =
      o?.status ?? (c.retired ? "retired" : "active");
    const doc: StoredCatalogItem = {
      _id: id,
      v: version,
      brand: c.brand,
      ...(o?.brandBn ? { brandBn: o.brandBn } : {}),
      companyId: c.companyId,
      formId: c.formId,
      strength: c.strength,
      genericIds: c.genericIds,
      genericText: c.generics.join(" + "),
      dar: [...c.dar].sort((a, b) => (a.no < b.no ? -1 : 1)),
      rx,
      system: c.system,
      coldChain: o?.coldChain ?? isColdChain(c.generics, c.formId),
      status,
      ...(status === "recalled" && o?.recallBatchKeys?.length
        ? { recallBatchKeys: o.recallBatchKeys }
        : {}),
      ...(o?.mergedInto ? { mergedInto: o.mergedInto } : {}),
      packs: o?.packs ?? before?.packs ?? [],
      tok: catalogTokens({
        brand: c.brand,
        brandBn: o?.brandBn,
        strength: c.strength,
        generics: c.generics,
        formAbbr: form?.abbr,
        formName: form?.name,
        company: companyShort || companies.get(c.companyId)?.name,
      }),
      matchKey: c.matchKey,
      looseKey: c.looseKey,
      rawKeys: [...new Set([...(before?.rawKeys ?? []), ...c.rawKeys])].sort(),
      hash: "",
      updatedAt: nowIso,
    };
    doc.hash = rowHash(itemRow(doc));
    if (before && before.hash === doc.hash) {
      unchanged++;
      next.push({ ...before, rawKeys: doc.rawKeys });
      continue;
    }
    if (before) updated++;
    else added++;
    next.push(doc);
  }
  // Old rows nothing matched: retired (never deleted, the id never reused).
  for (const o of orphans) {
    if (o.status === "retired") {
      unchanged++;
      next.push(o);
      continue;
    }
    const doc: StoredCatalogItem = {
      ...o,
      status: "retired",
      v: version,
      updatedAt: nowIso,
    };
    delete doc.recallBatchKeys;
    doc.hash = rowHash(itemRow(doc));
    retired++;
    next.push(doc);
  }
  // Rows merged into others earlier stay as they are.
  for (const d of old)
    if (!taken.has(d._id) && d.mergedInto) {
      unchanged++;
      next.push(d);
    }

  // Companies, generics and forms: replaced whole; a company no row names any more is inactive.
  const companyDocs = new Map<string, Record<string, unknown>>();
  for (const d of await db
    .collection<{ _id: string }>(CATALOG_COL.companies)
    .find({})
    .toArray())
    companyDocs.set(d._id, { ...d, status: "inactive" });
  for (const [id, c] of companies)
    companyDocs.set(id, {
      _id: id,
      name: c.name,
      short: c.short,
      status: "active",
    });
  const genericDocs = new Map<string, Record<string, unknown>>();
  for (const d of await db
    .collection<{ _id: string }>(CATALOG_COL.generics)
    .find({})
    .toArray())
    genericDocs.set(d._id, d);
  for (const [id, name] of generics) {
    const rx = classifier.genericClass(name);
    genericDocs.set(id, {
      _id: id,
      name,
      ...(rx ? { rx } : {}),
      ...(rx === "otc" ? { otc: true } : {}),
      ...(rx === "antibiotic" ? { antibiotic: true } : {}),
      tok: genericTokens(name),
    });
  }
  const formDocs = canonicalForms();

  const sameAs = async (
    collection: string,
    docs: Array<Record<string, unknown>>,
  ) => {
    const stored = await db
      .collection<{ _id: string }>(collection)
      .find({})
      .toArray();
    const key = (list: Array<Record<string, unknown>>) =>
      sha256Hex(
        JSON.stringify(
          [...list].map((d) => JSON.stringify(d, Object.keys(d).sort())).sort(),
        ),
      );
    return key(stored as never) === key(docs);
  };
  const tablesSame =
    (await sameAs(CATALOG_COL.companies, [...companyDocs.values()])) &&
    (await sameAs(CATALOG_COL.generics, [...genericDocs.values()])) &&
    (await sameAs(CATALOG_COL.forms, formDocs as never));
  const published = meta?.version ?? 0;
  const unpublished = !!building || old.some((d) => d.v > published);
  const changed =
    !meta ||
    added + updated + retired > 0 ||
    !tablesSame ||
    unpublished ||
    !!options.force;

  // A fetch cut short looks like the registry dropping most medicines: refused, unless the
  // operator says so (every shop's search would go blank until the next full build).
  const liveBefore = old.filter(
    (d) => d.status !== "retired" && !d.mergedInto,
  ).length;
  const retireLimit = Math.max(
    options.massRetireMin ?? 50,
    Math.floor(liveBefore * (options.massRetireShare ?? 0.05)),
  );
  if (
    meta &&
    retired > retireLimit &&
    !options.allowMassRetire &&
    !options.dryRun
  )
    throw new Error(
      `Refusing to retire ${retired} of ${liveBefore} live items (more than ${retireLimit}): was the registry read in full? Re-run with --allow-mass-retire if this is right.`,
    );

  if (options.dryRun) {
    log(
      `Dry run (nothing written): version ${changed ? version : published} would have ${added} new, ${updated} changed, ${retired} retired, ${unchanged} unchanged; ${review.length} for review.`,
    );
    return {
      version: changed ? version : published,
      changed,
      dryRun: true,
      added,
      updated,
      unchanged,
      retired,
      review: review.length,
      unmappedForms,
      counts: meta?.counts ?? { items: 0, generics: 0, companies: 0, forms: 0 },
      chunks: 0,
      shipped: 0,
    };
  }

  if (!changed && meta) {
    log(`Nothing changed: catalog stays at version ${meta.version}.`);
    return {
      version: meta.version,
      changed: false,
      added,
      updated,
      unchanged,
      retired,
      review: 0,
      unmappedForms,
      counts: meta.counts,
      chunks: meta.chunks.length,
      shipped: meta.chunks.reduce((n, c) => n + c.rows, 0),
    };
  }

  // 5. The snapshot's rows (checked), then: note the build as under way, write the snapshot, then
  // the tables, then switch the manifest (and clear the note). Whatever stops it midway, the next
  // build publishes.
  // Which rows ship: active, suspended, banned, recalled; and retired ones a shop still points at.
  const retiredIds = next
    .filter((d) => !SHIPPED_STATUSES.includes(d.status))
    .map((d) => d._id);
  const referenced = new Set(
    retiredIds.length
      ? ((await db.collection("pharmacyProducts").distinct("catalogId", {
          catalogId: { $in: retiredIds },
        })) as string[])
      : [],
  );
  const shippedItems = next
    .filter((d) => SHIPPED_STATUSES.includes(d.status) || referenced.has(d._id))
    .sort((a, b) => (a._id < b._id ? -1 : 1));
  const usedGenerics = new Set(shippedItems.flatMap((d) => d.genericIds));
  const usedCompanies = new Set(shippedItems.map((d) => d.companyId));
  const lines: string[] = [];
  const line = (t: string, row: Record<string, unknown>) =>
    lines.push(JSON.stringify({ t, ...row }));
  for (const f of [...formDocs].sort((a, b) => (a._id < b._id ? -1 : 1))) {
    const { _id, ...rest } = f;
    line("form", { id: _id, ...rest });
  }
  for (const c of [...companyDocs.values()]
    .filter((c) => usedCompanies.has(String(c._id)))
    .sort((a, b) => (String(a._id) < String(b._id) ? -1 : 1))) {
    const { _id, ...rest } = c;
    line("company", { id: _id, ...rest });
  }
  for (const g of [...genericDocs.values()]
    .filter((g) => usedGenerics.has(String(g._id)))
    .sort((a, b) => (String(a._id) < String(b._id) ? -1 : 1))) {
    const { _id, ...rest } = g;
    line("generic", { id: _id, ...rest });
  }
  for (const d of shippedItems) line("item", itemRow(d));

  // Every row must be one a device reads (it skips a line that does not parse): a row the schema
  // refuses would be on the server and missing on every phone. Nothing is published until fixed.
  const invalid: string[] = [];
  for (const text of lines) {
    const parsed = catalogChunkRow.safeParse(JSON.parse(text));
    if (!parsed.success)
      invalid.push(
        `${text.slice(0, 160)} → ${parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      );
  }
  if (invalid.length > 0)
    throw new Error(
      `${invalid.length} catalog row(s) a device could not read; nothing was published:\n${invalid
        .slice(0, 20)
        .join("\n")}`,
    );

  await db
    .collection<{ _id: string; version: number; at: string }>(CATALOG_COL.meta)
    .replaceOne({ _id: BUILDING }, { version, at: nowIso }, { upsert: true });
  const chunks: StoredCatalogMeta["chunks"] = [];
  const chunkCol = db.collection<StoredCatalogChunk>(CATALOG_COL.chunks);
  for (let n = 0; n * chunkRows < lines.length; n++) {
    const part = lines.slice(n * chunkRows, (n + 1) * chunkRows);
    const gz = gzipSync(Buffer.from(`${part.join("\n")}\n`, "utf8"), {
      level: 9,
    });
    const sha256 = sha256Hex(gz);
    await chunkCol.replaceOne(
      { _id: `${version}:${n}` },
      {
        version,
        n,
        rows: part.length,
        sha256,
        bytes: gz.length,
        data: new Binary(gz),
      },
      { upsert: true },
    );
    chunks.push({ n, rows: part.length, sha256, bytes: gz.length });
  }
  // What changed since the published version, for devices that have it (its snapshot against this
  // one). Without a readable snapshot to compare with there is no list, and they download it all.
  let delta: BuildReport["delta"];
  const before = meta ? await snapshotLines(db, meta) : null;
  if (meta && before) {
    const list = catalogChangeList({
      version,
      schema: CATALOG_SCHEMA_VERSION,
      previous: { version: meta.version, schema: meta.schema },
      before,
      after: lines,
    });
    const { changed: changedRows, removed: removedRows, ...facts } = list;
    await db.collection<StoredCatalogChanges>(CATALOG_COL.changes).replaceOne(
      { _id: version },
      {
        ...facts,
        data: new Binary(
          gzipSync(
            JSON.stringify({ changed: changedRows, removed: removedRows }),
          ),
        ),
      },
      { upsert: true },
    );
    if (!list.full)
      delta = { changed: changedRows.length, removed: removedRows.length };
  }
  // The tables (after the snapshot: until the manifest switches, nothing reads them as published).
  if (unique.size > 0)
    await db.collection(CATALOG_COL.raw).bulkWrite(
      [...unique.values()].map((r) => ({
        replaceOne: {
          filter: { _id: r.key },
          replacement: { ...r, seenAt: nowIso, seenInVersion: version },
          upsert: true,
        },
      })) as never,
      { ordered: false },
    );
  const changedItems = next.filter(
    (d) => !byId.has(d._id) || byId.get(d._id)?.hash !== d.hash,
  );
  // (rawKeys of an unchanged row may have grown: kept too.)
  const grown = next.filter(
    (d) =>
      byId.has(d._id) &&
      byId.get(d._id)?.hash === d.hash &&
      (byId.get(d._id)?.rawKeys.length ?? 0) !== d.rawKeys.length,
  );
  const replaceAll = (docs: Array<{ _id: string }>) =>
    docs.map((d) => ({
      replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true },
    }));
  if (changedItems.length + grown.length > 0)
    await itemsCol.bulkWrite(replaceAll([...changedItems, ...grown]) as never, {
      ordered: false,
    });
  for (const [collection, docs] of [
    [CATALOG_COL.companies, [...companyDocs.values()]],
    [CATALOG_COL.generics, [...genericDocs.values()]],
    [CATALOG_COL.forms, formDocs],
  ] as const)
    if (docs.length > 0)
      await db
        .collection(collection)
        .bulkWrite(replaceAll(docs as never) as never, { ordered: false });
  if (review.length > 0)
    await db.collection(CATALOG_COL.review).bulkWrite(
      review.map((r) => ({
        replaceOne: { filter: { _id: r._id }, replacement: r, upsert: true },
      })) as never,
      { ordered: false },
    );

  const counts = {
    items: shippedItems.length,
    generics: usedGenerics.size,
    companies: usedCompanies.size,
    forms: formDocs.length,
  };
  await db.collection<StoredCatalogMeta>(CATALOG_COL.meta).replaceOne(
    { _id: "current" },
    {
      version,
      schema: CATALOG_SCHEMA_VERSION,
      builtAt: nowIso,
      counts,
      chunks,
    },
    { upsert: true },
  );
  await db
    .collection<{ _id: string }>(CATALOG_COL.meta)
    .deleteOne({ _id: BUILDING });
  // Old versions' chunks go (a device in the middle of one starts again from the new manifest).
  await chunkCol.deleteMany({
    version: { $lte: version - (options.keepVersions ?? 2) },
  });
  // And the change lists no delta reaches back to.
  await db
    .collection<StoredCatalogChanges>(CATALOG_COL.changes)
    .deleteMany({ version: { $lte: version - CATALOG_DELTA_MAX_VERSIONS } });
  invalidateCatalogCache(db);
  log(
    `Catalog version ${version}: ${added} new, ${updated} changed, ${retired} retired, ${unchanged} unchanged; ${review.length} for review; ${chunks.length} chunks; ${delta ? `delta of ${delta.changed} changed and ${delta.removed} removed rows` : "no delta (devices download the whole snapshot)"}.`,
  );
  return {
    version,
    changed: true,
    added,
    updated,
    unchanged,
    retired,
    review: review.length,
    unmappedForms,
    counts,
    chunks: chunks.length,
    shipped: shippedItems.length,
    ...(delta ? { delta } : {}),
  };
}
