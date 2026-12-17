import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { clean } from "./parse";

/**
 * The registry source: the DGHS OCL terminology server (plan §4.1),
 * `https://api.tr.ocl.dghs.gov.bd/orgs/MoHFW/sources/DGDA-Drugs/concepts/`. Each concept of class
 * "Drug" carries the registration in `extras`: `company`, `dar_number`, `trade_name`,
 * `dosage_form`, `dar_quality_flag` and `generic_content_raw` (the strength is inside the generic
 * text), plus `retired`, and its ingredient links in `mappings` (to ICD-11).
 *
 * Data-source rule (docs/CATALOG.md): only this public registry (and the DGDA export) are read.
 * Never medex, Arogga, medEasy, Kaggle, Mendeley or scraped copies.
 */

/** One registry row, as the pipeline reads it (whatever source it came from). */
export interface RawRecord {
  /** "ocl:<uuid>": unique per source row, stable between fetches. */
  key: string;
  source: "ocl" | "dgda" | "fixture";
  brand: string;
  company: string;
  dar: string;
  darFlag?: string;
  dosageForm: string;
  genericRaw: string;
  /** Ingredient names from the mappings, when given. */
  ingredients?: string[];
  retired?: boolean;
  /** allopathic (default), unani, ayurvedic, herbal, homeopathic. */
  system?: string;
}

/** The parts of an OCL concept the pipeline reads (everything else is ignored). */
export interface OclConcept {
  uuid?: string;
  id?: string;
  concept_class?: string;
  display_name?: string;
  retired?: boolean;
  extras?: Record<string, unknown> | null;
  mappings?: Array<{
    map_type?: string;
    to_concept_name?: string | null;
    to_concept_code?: string | null;
  }> | null;
}

const str = (v: unknown) => (typeof v === "string" ? clean(v) : "");

/** An OCL concept as a raw record, or null when it is not a usable drug row. */
export function fromOclConcept(c: OclConcept): RawRecord | null {
  const extras = c.extras ?? {};
  const id = str(c.uuid) || str(c.id);
  const brand = str(extras.trade_name) || str(c.display_name);
  if (!id || !brand) return null;
  if (c.concept_class && c.concept_class !== "Drug") return null;
  const ingredients = (c.mappings ?? [])
    .map((m) => str(m.to_concept_name))
    .filter(Boolean);
  const flag = str(extras.dar_quality_flag);
  const system = str(extras.system).toLowerCase();
  return {
    key: `ocl:${id}`,
    source: "ocl",
    brand,
    company: str(extras.company),
    dar: str(extras.dar_number),
    ...(flag ? { darFlag: flag } : {}),
    dosageForm: str(extras.dosage_form),
    genericRaw: str(extras.generic_content_raw),
    ...(ingredients.length ? { ingredients } : {}),
    ...(c.retired ? { retired: true } : {}),
    ...(system ? { system } : {}),
  };
}

export const OCL_CONCEPTS_URL =
  "https://api.tr.ocl.dghs.gov.bd/orgs/MoHFW/sources/DGDA-Drugs/concepts/";

/**
 * Every drug concept of the registry, page by page (the operator's monthly run; never from a test).
 * Pages of `pageSize`, a pause between pages, stops at the first short page. When the registry says
 * how many concepts there are (the `num_found` header), a full read that got fewer fails: a page
 * cut short must never look like medicines leaving the registry.
 */
export async function fetchOcl(options: {
  pageSize?: number;
  pauseMs?: number;
  maxPages?: number;
  log?: (line: string) => void;
}): Promise<RawRecord[]> {
  const pageSize = options.pageSize ?? 500;
  const out: RawRecord[] = [];
  let seen = 0;
  let expected: number | null = null;
  let stoppedShort = false;
  for (let page = 1; page <= (options.maxPages ?? 1000); page++) {
    const url = `${OCL_CONCEPTS_URL}?limit=${pageSize}&page=${page}&verbose=true&includeMappings=true`;
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok)
      throw new Error(`OCL page ${page}: HTTP ${response.status}`);
    const concepts = (await response.json()) as OclConcept[];
    const found = Number(response.headers.get("num_found"));
    if (Number.isFinite(found) && found > 0) expected = found;
    seen += concepts.length;
    for (const c of concepts) {
      const raw = fromOclConcept(c);
      if (raw) out.push(raw);
    }
    options.log?.(`OCL page ${page}: ${concepts.length} concepts`);
    if (concepts.length < pageSize) {
      stoppedShort = true;
      break;
    }
    await new Promise((r) => setTimeout(r, options.pauseMs ?? 500));
  }
  // A full read (not limited by maxPages) must have seen every concept the registry counts.
  if (
    expected !== null &&
    seen < expected &&
    (stoppedShort || options.maxPages === undefined)
  )
    throw new Error(
      `OCL: read ${seen} of ${expected} concepts; the registry was not read in full.`,
    );
  return out;
}

/**
 * Raw records from a folder (`--from <dir>`): every `*.json` file that is an array of OCL concepts
 * or of raw records (`overrides.json` there is read separately). The tests use the fixture folder.
 */
export async function readRawDir(dir: string): Promise<RawRecord[]> {
  const out: RawRecord[] = [];
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".json") && f !== "overrides.json")
    .sort();
  for (const file of files) {
    const rows = JSON.parse(await readFile(join(dir, file), "utf8"));
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (row && typeof row === "object" && "extras" in row) {
        const raw = fromOclConcept(row as OclConcept);
        if (raw) out.push(raw);
      } else if (row && typeof row === "object" && "key" in row)
        out.push(row as RawRecord);
    }
  }
  return out;
}
