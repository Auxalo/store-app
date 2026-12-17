import { existsSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "@/db/server/mongo";
import { ensureCatalogIndexes } from "@/server/catalog/store";
import { fetchOcl, type RawRecord, readRawDir } from "./ocl";
import { loadOverrides } from "./overrides";
import { buildCatalog } from "./pipeline";

/**
 * pnpm catalog:build [--from <dir>] [--overrides <file>] [--force] [--max-pages N] [--dry-run]
 *                    [--allow-mass-retire]
 *
 * Builds a new version of the medicine catalog in the database of .env.local (see
 * docs/CATALOG.md). Without --from it reads the public DGHS OCL registry, page by page; with
 * --from it reads the JSON files of a folder (an export saved earlier, or the test fixture in
 * scripts/catalog/fixtures). scripts/catalog/overrides.json is always applied, then an
 * overrides.json inside the --from folder, then --overrides.
 *
 * --max-pages reads only the first pages of the registry: always a dry run (it reports, writes
 * nothing), since publishing it would retire every medicine it did not see. --dry-run does the same
 * for a full read. A build that would retire more than 5% of the live items is refused unless
 * --allow-mass-retire.
 */
const flags = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) continue;
  const next = argv[i + 1];
  if (next !== undefined && !next.startsWith("--")) {
    flags.set(argv[i].slice(2), next);
    i++;
  } else flags.set(argv[i].slice(2), "true");
}

const from = flags.get("from");
const overridePaths = ["scripts/catalog/overrides.json"];
if (from && existsSync(join(from, "overrides.json")))
  overridePaths.push(join(from, "overrides.json"));
const extra = flags.get("overrides");
if (extra) overridePaths.push(extra);

const log = (line: string) => console.log(line);
const partial = flags.has("max-pages");
const dryRun = partial || flags.get("dry-run") === "true";
if (partial)
  log(
    "--max-pages: a partial read, so this is a dry run (nothing is written).",
  );
const raws: RawRecord[] = from
  ? await readRawDir(from)
  : await fetchOcl({
      log,
      maxPages: flags.has("max-pages")
        ? Number(flags.get("max-pages"))
        : undefined,
    });
log(
  `${raws.length} registry rows read${from ? ` from ${from}` : " from OCL"}.`,
);

const db = await getDb();
await ensureCatalogIndexes(db);
const report = await buildCatalog(
  db,
  raws,
  await loadOverrides(overridePaths),
  {
    force: flags.get("force") === "true",
    dryRun,
    allowMassRetire: flags.get("allow-mass-retire") === "true",
    log,
  },
);
const unmapped = Object.entries(report.unmappedForms).sort(
  (a, b) => b[1] - a[1],
);
if (unmapped.length) {
  log(
    "Dosage forms that fell back to 'other' (add them to scripts/catalog/forms.ts or overrides.json 'forms'):",
  );
  for (const [name, n] of unmapped) log(`  ${n}\t${name}`);
}
if (report.review > 0)
  log(
    `${report.review} near miss(es) wait in medCatalogReview (see docs/CATALOG.md).`,
  );
log(JSON.stringify({ ...report, unmappedForms: undefined }));
process.exit(0);
