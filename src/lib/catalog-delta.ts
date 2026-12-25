import type {
  CatalogChunkRow,
  CatalogDelta,
  CatalogRowKind,
  CatalogRowRef,
} from "@/schemas/catalog";

/**
 * Catalog deltas (plan §4.3, Phase 5): instead of the whole snapshot, a device a few versions behind
 * downloads only the rows that changed. Pure rules shared by the build (what changed in a version),
 * the server (`GET /api/catalog/delta?since=N`) and the device (what to write):
 *
 *   build   catalogChanges(old snapshot lines, new snapshot lines) → stored per version
 *   server  planCatalogDelta(since, the live version, the stored lists) → a CatalogDelta
 *   device  catalogUpdateKind(what it has, the manifest) → none | delta | full
 *           splitCatalogDelta(delta, the ids its shop points at) → rows to put, delete and retire
 *
 * Whatever cannot be answered exactly is answered "full": the device then downloads the snapshot,
 * which is always right.
 */

/** A device more versions behind than this downloads the whole snapshot. */
export const CATALOG_DELTA_MAX_VERSIONS = 6;
/** A delta of more rows than this (put and removed) is not worth it: the whole snapshot instead. */
export const CATALOG_DELTA_MAX_ROWS = 3000;

/** What one build changed in the snapshot. */
export interface CatalogChangeList {
  /** The version this build published. */
  version: number;
  /** The version published before it. */
  from: number;
  schema: number;
  fromSchema: number;
  /** Too many rows to send (`changed` and `removed` are then empty): download the snapshot. */
  full: boolean;
  /** New and changed rows, as shipped. */
  changed: CatalogChunkRow[];
  /** Rows the snapshot no longer has. */
  removed: CatalogRowRef[];
}

/** JSON with the keys in order, so the order fields were written in is never a change. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
};

const rowKey = (row: CatalogRowRef) => `${row.t}:${row.id}`;

/** What changed between two snapshots (their NDJSON lines; empty lines are skipped). */
export function catalogChanges(
  before: Iterable<string>,
  after: Iterable<string>,
): { changed: CatalogChunkRow[]; removed: CatalogRowRef[] } {
  const old = new Map<string, string>();
  for (const line of before) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as CatalogChunkRow;
    old.set(rowKey(row), canonical(row));
  }
  const changed: CatalogChunkRow[] = [];
  for (const line of after) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as CatalogChunkRow;
    const key = rowKey(row);
    if (old.get(key) !== canonical(row)) changed.push(row);
    old.delete(key);
  }
  const removed = [...old.keys()].map((key): CatalogRowRef => {
    const colon = key.indexOf(":");
    return {
      t: key.slice(0, colon) as CatalogRowKind,
      id: key.slice(colon + 1),
    };
  });
  return { changed, removed };
}

/** The change list a build stores for its version. */
export function catalogChangeList(input: {
  version: number;
  schema: number;
  previous: { version: number; schema: number };
  before: Iterable<string>;
  after: Iterable<string>;
  maxRows?: number;
}): CatalogChangeList {
  const { changed, removed } = catalogChanges(input.before, input.after);
  const full =
    input.schema !== input.previous.schema ||
    changed.length + removed.length > (input.maxRows ?? CATALOG_DELTA_MAX_ROWS);
  return {
    version: input.version,
    from: input.previous.version,
    schema: input.schema,
    fromSchema: input.previous.schema,
    full,
    changed: full ? [] : changed,
    removed: full ? [] : removed,
  };
}

/**
 * The answer for a device on version `since`. `lists` holds the change lists of the versions after
 * it (any order; others are ignored). The lists must join up from `since` to the live version
 * without a gap; the last word on a row wins (changed, then removed: removed).
 */
export function planCatalogDelta(input: {
  since: number;
  live: {
    version: number;
    schema: number;
    builtAt?: string;
    counts?: Extract<CatalogDelta, { full: false }>["counts"];
  };
  lists: Iterable<CatalogChangeList>;
  maxRows?: number;
}): CatalogDelta {
  const { since, live } = input;
  const { version, schema } = live;
  const full = (
    reason: Extract<CatalogDelta, { full: true }>["reason"],
  ): CatalogDelta => ({ full: true, version, schema, reason });

  // (A device ahead of the server: the server was put back to an older catalog.)
  if (since < 1 || since > version) return full("unknownVersion");
  if (version - since > CATALOG_DELTA_MAX_VERSIONS) return full("tooOld");

  const byFrom = new Map<number, CatalogChangeList>();
  for (const list of input.lists) byFrom.set(list.from, list);
  const changed = new Map<string, CatalogChunkRow>();
  const removed = new Map<string, CatalogRowRef>();
  for (let at = since; at < version; ) {
    const list = byFrom.get(at);
    if (!list || list.version <= at || list.version > version)
      return full("unknownVersion");
    if (list.schema !== schema || list.fromSchema !== schema)
      return full("schema");
    if (list.full) return full("tooBig");
    for (const row of list.changed) {
      changed.set(rowKey(row), row);
      removed.delete(rowKey(row));
    }
    for (const ref of list.removed) {
      changed.delete(rowKey(ref));
      removed.set(rowKey(ref), { t: ref.t, id: ref.id });
    }
    at = list.version;
  }
  if (changed.size + removed.size > (input.maxRows ?? CATALOG_DELTA_MAX_ROWS))
    return full("tooBig");
  return {
    full: false,
    from: since,
    version,
    schema,
    ...(live.builtAt ? { builtAt: live.builtAt } : {}),
    ...(live.counts ? { counts: live.counts } : {}),
    changed: [...changed.values()],
    removed: [...removed.values()],
  };
}

/**
 * How a device gets to the manifest's version. A live catalog that left out rows it could not read
 * (`skipped`) takes the whole snapshot, which gives a newer app the chance to read them.
 */
export function catalogUpdateKind(
  live: { version: number; schema: number; skipped?: number } | null,
  manifest: { version: number; schema: number },
): "none" | "delta" | "full" {
  if (!live) return "full";
  if (live.schema !== manifest.schema) return "full";
  if (live.version === manifest.version) return "none";
  if (live.skipped) return "full";
  const behind = manifest.version - live.version;
  return behind > 0 && behind <= CATALOG_DELTA_MAX_VERSIONS ? "delta" : "full";
}

/** Whether a delta takes this device's catalog exactly to where it says. */
export const catalogDeltaApplies = (
  delta: CatalogDelta,
  live: { version: number; schema: number },
): delta is Extract<CatalogDelta, { full: false }> =>
  !delta.full && delta.from === live.version && delta.schema === live.schema;

type RowOf<T extends CatalogRowKind> = Omit<
  Extract<CatalogChunkRow, { t: T }>,
  "t"
>;

export interface CatalogDeltaPlan {
  items: { put: Array<RowOf<"item">>; delete: string[] };
  generics: { put: Array<RowOf<"generic">>; delete: string[] };
  companies: { put: Array<RowOf<"company">>; delete: string[] };
  forms: { put: Array<RowOf<"form">>; delete: string[] };
  /**
   * Items the snapshot dropped that the shop's medicines point at: kept, marked `retired` (as when
   * a whole snapshot is swapped in), so their names still show on old products.
   */
  retire: string[];
}

/** What a device writes for a delta, table by table (rows without `t`), in ONE transaction. */
export function splitCatalogDelta(
  delta: Extract<CatalogDelta, { full: false }>,
  referenced: ReadonlySet<string>,
): CatalogDeltaPlan {
  const plan: CatalogDeltaPlan = {
    items: { put: [], delete: [] },
    generics: { put: [], delete: [] },
    companies: { put: [], delete: [] },
    forms: { put: [], delete: [] },
    retire: [],
  };
  for (const changed of delta.changed) {
    if (changed.t === "item") {
      const { t: _t, ...row } = changed;
      plan.items.put.push(row);
    } else if (changed.t === "generic") {
      const { t: _t, ...row } = changed;
      plan.generics.put.push(row);
    } else if (changed.t === "company") {
      const { t: _t, ...row } = changed;
      plan.companies.put.push(row);
    } else {
      const { t: _t, ...row } = changed;
      plan.forms.put.push(row);
    }
  }
  const tables = {
    item: plan.items,
    generic: plan.generics,
    company: plan.companies,
    form: plan.forms,
  };
  for (const ref of delta.removed) {
    if (ref.t === "item" && referenced.has(ref.id)) plan.retire.push(ref.id);
    else tables[ref.t].delete.push(ref.id);
  }
  return plan;
}
