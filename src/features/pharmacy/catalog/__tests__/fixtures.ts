import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  type CatalogChangeList,
  catalogChangeList,
  planCatalogDelta,
} from "@/lib/catalog-delta";
import { catalogTokens } from "@/lib/catalog-tokens";
import { MED_FORMS } from "@/lib/med-forms";
import {
  type CatalogDelta,
  type CatalogManifest,
  catalogChunkPath,
} from "@/schemas/catalog";

/**
 * TEST DATA ONLY: a hand-written handful of well-known Bangladeshi medicines (no prices) and, for
 * the timing test, synthetic rows. Not taken from any dataset.
 */

export type Row = Record<string, unknown> & { t: string; id: string };

const COMPANIES: Row[] = [
  {
    t: "company",
    id: "co-bex",
    name: "Beximco Pharmaceuticals",
    short: "Beximco",
  },
  {
    t: "company",
    id: "co-sq",
    name: "Square Pharmaceuticals",
    short: "Square",
  },
  {
    t: "company",
    id: "co-inc",
    name: "Incepta Pharmaceuticals",
    short: "Incepta",
  },
  { t: "company", id: "co-acme", name: "The ACME Laboratories", short: "ACME" },
];

const GENERICS: Row[] = [
  {
    t: "generic",
    id: "g-para",
    name: "Paracetamol",
    rx: "otc",
    tok: ["paracetamol"],
  },
  { t: "generic", id: "g-omep", name: "Omeprazole", tok: ["omeprazole"] },
  { t: "generic", id: "g-esom", name: "Esomeprazole", tok: ["esomeprazole"] },
  {
    t: "generic",
    id: "g-azi",
    name: "Azithromycin",
    rx: "antibiotic",
    tok: ["azithromycin"],
  },
  { t: "generic", id: "g-caff", name: "Caffeine", tok: ["caffeine"] },
];

const formRows = (): Row[] =>
  MED_FORMS.map((f) => ({
    t: "form",
    id: f.id,
    name: f.name,
    nameBn: f.nameBn,
    abbr: f.abbr,
    base: f.base,
    splittable: f.splittable,
  }));

const formOf = (id: string) => MED_FORMS.find((f) => f.id === id);
const companyOf = (id: string) => COMPANIES.find((c) => c.id === id);

export function item(
  id: string,
  brand: string,
  strength: string,
  formId: string,
  companyId: string,
  generics: Array<[string, string]>,
  extra: Record<string, unknown> = {},
): Row {
  const form = formOf(formId);
  return {
    t: "item",
    id,
    v: 1,
    brand,
    companyId,
    formId,
    strength,
    genericIds: generics.map(([gid]) => gid),
    genericText: generics.map(([, name]) => name).join(" + "),
    rx: "unknown",
    status: "active",
    tok: catalogTokens({
      brand,
      strength,
      generics: generics.map(([, name]) => name),
      formAbbr: form?.abbr,
      formName: form?.name,
      company: String(companyOf(companyId)?.short ?? ""),
    }),
    ...extra,
  };
}

const PARA: [string, string] = ["g-para", "Paracetamol"];
const OMEP: [string, string] = ["g-omep", "Omeprazole"];

export const KNOWN_ITEMS: Row[] = [
  item("i-napa", "Napa", "500 mg", "tab", "co-bex", [PARA], { rx: "otc" }),
  item("i-napa-ext", "Napa Extra", "500 mg + 65 mg", "tab", "co-bex", [
    PARA,
    ["g-caff", "Caffeine"],
  ]),
  item("i-napa-syr", "Napa", "120 mg/5 ml", "syrup", "co-bex", [PARA]),
  item("i-ace", "Ace", "500 mg", "tab", "co-sq", [PARA], { rx: "otc" }),
  item("i-seclo20", "Seclo", "20 mg", "cap", "co-sq", [OMEP]),
  item("i-seclo40", "Seclo", "40 mg", "cap", "co-sq", [OMEP]),
  item("i-losectil", "Losectil", "20 mg", "cap", "co-inc", [OMEP]),
  item("i-maxpro", "Maxpro", "20 mg", "tab", "co-inc", [
    ["g-esom", "Esomeprazole"],
  ]),
  item(
    "i-zimax",
    "Zimax",
    "500 mg",
    "tab",
    "co-sq",
    [["g-azi", "Azithromycin"]],
    {
      rx: "antibiotic",
    },
  ),
  item("i-banned", "Oldcure", "10 mg", "tab", "co-acme", [PARA], {
    status: "banned",
  }),
  item("i-recall", "Recallo", "250 mg", "tab", "co-acme", [PARA], {
    status: "recalled",
    recallBatchKeys: ["BX-2307A"],
  }),
];

/** Synthetic medicines ("Medi1234 10 mg Tab") for the timing test. */
export function syntheticItems(n: number): Row[] {
  const syllables = [
    "na",
    "pa",
    "se",
    "clo",
    "max",
    "pro",
    "zi",
    "ce",
    "fo",
    "lo",
    "ta",
    "mi",
    "ra",
    "vo",
    "dex",
  ];
  const strengths = [
    "5 mg",
    "10 mg",
    "20 mg",
    "40 mg",
    "100 mg",
    "250 mg",
    "500 mg",
    "120 mg/5 ml",
  ];
  const forms = ["tab", "cap", "syrup", "inj", "cream"];
  const out: Row[] = [];
  for (let i = 0; i < n; i++) {
    const a = syllables[i % syllables.length];
    const b = syllables[Math.floor(i / syllables.length) % syllables.length];
    const c = syllables[Math.floor(i / 225) % syllables.length];
    const brand = `${a}${b}${c}${i % 7 === 0 ? "" : i % 10}`;
    out.push(
      item(
        `s-${i}`,
        brand[0].toUpperCase() + brand.slice(1),
        strengths[i % strengths.length],
        forms[i % forms.length],
        COMPANIES[i % COMPANIES.length].id,
        [
          GENERICS.map((g) => [g.id, String(g.name)] as [string, string])[
            i % 4
          ],
        ],
      ),
    );
  }
  return out;
}

export interface Snapshot {
  manifest: CatalogManifest;
  files: Map<string, Uint8Array>;
  /** The NDJSON lines it was made from (what the build compares two versions by). */
  lines: string[];
}

/** A snapshot as the server serves it: chunks of gzipped NDJSON and their sha256. */
export function buildSnapshot(
  version: number,
  items: Row[],
  chunkRows = 2000,
): Snapshot {
  const rows = [...formRows(), ...COMPANIES, ...GENERICS, ...items];
  const files = new Map<string, Uint8Array>();
  const chunks: CatalogManifest["chunks"] = [];
  for (let n = 0; n * chunkRows < rows.length; n++) {
    const slice = rows.slice(n * chunkRows, (n + 1) * chunkRows);
    const bytes = new Uint8Array(
      gzipSync(`${slice.map((r) => JSON.stringify(r)).join("\n")}\n`),
    );
    const url = catalogChunkPath(version, n);
    files.set(url, bytes);
    chunks.push({
      url,
      rows: slice.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
    });
  }
  return {
    manifest: { version, schema: 1, chunks },
    files,
    lines: rows.map((row) => JSON.stringify(row)),
  };
}

/** The change lists the build stores between these versions (oldest first). */
export function changeLists(snapshots: Snapshot[]): CatalogChangeList[] {
  return snapshots.slice(1).map((after, i) => {
    const before = snapshots[i];
    return catalogChangeList({
      version: after.manifest.version,
      schema: after.manifest.schema,
      previous: before.manifest,
      before: before.lines,
      after: after.lines,
    });
  });
}

/** What the server answers a device on version `since`, when these versions were published. */
export const deltaBetween =
  (snapshots: Snapshot[]) =>
  (since: number): CatalogDelta =>
    planCatalogDelta({
      since,
      live: (snapshots.at(-1) as Snapshot).manifest,
      lists: changeLists(snapshots),
    });

/**
 * A fetch that serves a snapshot (and counts what was asked). `delta`: what the delta endpoint
 * answers (a Response as it is); without it there is no such endpoint, as on an older server.
 */
export function serve(
  snapshot: () => Snapshot,
  options: {
    failAt?: Set<string>;
    delta?: (since: number) => unknown;
  } = {},
) {
  const asked: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (options.failAt?.has(url)) throw new TypeError("network");
    const snap = snapshot();
    if (url === "/api/catalog/manifest")
      return new Response(JSON.stringify(snap.manifest), {
        headers: { "content-type": "application/json" },
      });
    const since = /^\/api\/catalog\/delta\?since=(\d+)$/.exec(url)?.[1];
    if (since && options.delta) {
      const answer = options.delta(Number(since));
      return answer instanceof Response
        ? answer
        : new Response(JSON.stringify(answer));
    }
    const file = snap.files.get(url);
    if (!file) return new Response("not found", { status: 404 });
    return new Response(file as BodyInit, {
      headers: { "content-type": "application/gzip" },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, asked };
}
