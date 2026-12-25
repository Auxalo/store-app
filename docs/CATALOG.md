# The medicine catalog (operator guide)

The pharmacy screens search a catalog of registered medicines (brand, strength, form, company,
generics, DAR number, Rx class). The server builds it into a versioned snapshot; every device
downloads that snapshot and searches it offline. Shops never write to it: a shop's own data about
a medicine (its MRP, packs, shelf, stricter Rx class, the owner's banned override) lives in its
`pharmacyProducts` record, which syncs like any other shop data.

## Where the data comes from (the rule)

- **Only** the DGHS registry, through its public OCL API
  (`https://api.openconceptlab.org/orgs/DGHS/sources/...`), plus our own hand-kept `overrides.json`.
- **Never** medex, Arogga, medEasy, Kaggle, Mendeley, scraped GitHub datasets or any other
  third-party copy. Do not commit any of them, not even as a test fixture.
- No prices come from the registry. An MRP is typed by the shop (or, rarely, a pack MRP the operator
  enters in `overrides.json` with its source and date). A catalog update never changes a shop's MRP.
- The test fixture (`scripts/catalog/fixtures/`) is about 30 hand-written medicines, marked as test
  data, with made-up `FIXTURE-` DAR numbers and no prices. It is not registry data.

## Building

```sh
pnpm catalog:build                    # fetch from OCL, build, publish a new version if anything changed
pnpm catalog:build --from <dir>       # build from saved *.json files (OCL concepts or raw records)
pnpm catalog:build --overrides <file> # an extra overrides file, applied last
pnpm catalog:build --force            # publish a new version even if nothing changed
pnpm catalog:build --max-pages 2      # fetch only the first pages: a dry run, nothing is written
pnpm catalog:build --dry-run          # a full build that reports what it would do and writes nothing
pnpm catalog:build --allow-mass-retire # publish even though more than 5% of the live items retire
```

Safety rails:

- A partial read (`--max-pages`) is always a dry run: publishing it would retire every medicine it
  did not see. A full OCL read that gets fewer concepts than the registry's `num_found` count fails.
- A build that would retire more than 5% of the live items (and more than 50) is refused unless
  `--allow-mass-retire`: a registry read cut short looks exactly like that.
- Every snapshot row is checked against the schema devices read (`src/schemas/catalog.ts`) before
  anything is published; a row that fails stops the build and is listed.
- A build that stopped midway (a crash, a lost connection) leaves a `building` note in
  `medCatalogMeta`; the next build publishes even if the tables already look up to date.

It needs `MONGODB_URI` like the other scripts and creates its indexes itself (`pnpm db:indexes`
creates them too). Overrides are merged in this order: `scripts/catalog/overrides.json`, then
`<from>/overrides.json`, then `--overrides`.

A local trial with the fixture: `pnpm catalog:build --from scripts/catalog/fixtures`.

What a build does:

1. Keeps every raw record it read (`medCatalogRaw`).
2. Groups the records by brand + strength + form + company, and matches each group to an existing
   item: first by an operator match in `overrides.matches`, then by that key, then by DAR number
   with brand + strength + form. **A matched item keeps its id forever.** An id is never reused.
3. A new group close to an existing item (same company, a spelling a letter or two apart) is *not*
   matched; it gets a new id and a **review entry** (`medCatalogReview`, kind `nearMiss`).
4. An item no longer in the registry is **retired**, never deleted (shops may still stock it; a
   retired item a shop links to still ships so its name keeps showing).
5. Writes forms, companies, generics and items; if anything changed, writes gzipped NDJSON chunks
   (2000 rows each), then the manifest. Older versions' chunks are kept for one more version (a
   device mid-download can finish), then removed.
6. Also stores what changed since the version before (its **change list**, `medCatalogChanges`): the
   new and changed rows, and the ids of the removed ones. The last 6 are kept.

## Updates on the devices

A device at most 6 versions behind downloads only what changed (`/api/catalog/delta`); a few hundred
rows instead of the whole catalog. It downloads the whole snapshot when it has none, is further
behind, when the row format (`schema`) changed, when more than 3000 rows changed, or when a change
list is missing. The build's last line says which it will be: `delta of 312 changed and 4 removed
rows`, or `no delta (devices download the whole snapshot)`.

Rows also carry search tokens for misspelt words: the sound of the brand, generic and company names
("seclo" and "seklo" are both `~scl`; a vowel at the start is always `a`, so এইস and "Ace" are both
`~as`). Any later change to these rules (`phoneticSkeleton` in `src/lib/catalog-tokens.ts`) changes
most rows again. **The first build after that was added changes every row**, so
it is a whole download for every device, once.

The build prints unmapped dosage forms (they become "Other"); add their spelling to the `forms`
section of `overrides.json`, or to `scripts/catalog/forms.ts` if it is common.

## The review queue

`medCatalogReview` holds `{ kind: "nearMiss", status: "open", existingId, newId, distance, hint }`.
For each open entry, decide:

- **Same medicine, renamed**: add `"matches": { "<raw key from the hint>": "<existingId>" }` to
  `overrides.json` and rebuild. The old id comes back to life; the id made for the new spelling is
  retired (never reused).
- **Different medicine**: nothing to do. Set the entry's `status` to `"closed"`.

## overrides.json

```jsonc
{
  "classes": {
    "otc": ["paracetamol", { "generic": "a + b + c", "forms": ["sachet"], "whole": true }],
    "antibiotic": [{ "generic": "amoxicillin", "forms": ["systemic"] }],
    "psychotropic": [], "narcotic": [],
    "_needsReview": "pharmacist + lawyer (plan Q4)"
  },
  "items":   { "<itemId> | dar:<no> | raw:<key>": { "status": "banned", "rx": "rx", "coldChain": true,
               "recallBatchKeys": ["..."], "brandBn": "...", "packs": [...], "note": "..." } },
  "matches": { "<raw key>": "<itemId>" },
  "forms":   { "<raw spelling, lower case>": "<form id>" },
  "companies": { "<registry name>": { "short": "Square" } }
}
```

- An item's class is the strictest of its generics' classes (`unknown` when not listed); `whole`
  entries classify a fixed combination as a whole. Shops may make a class stricter, never looser.
- The seed lists only antibiotics and clearly-OTC products. **Psychotropic and narcotic lists stay
  empty until a pharmacist and a lawyer review them (plan Q4).**
- `status: "banned"` stops the medicine at the counter (online sales are refused with
  `BANNED_ITEM`; a sale pushed from an offline device is kept and flagged `bannedItem`). Only the
  owner can override, per catalog version.
- `status: "recalled"` with `recallBatchKeys` stops those batches only (`RECALLED_BATCH`; flagged
  `recalledBatch` when pushed). Batch keys are normalised like the app's (`batchKey`).

## Endpoints (public, no sign-in)

| | |
|---|---|
| `GET /api/catalog/manifest` | `{ version, schema, builtAt, counts, chunks: [{ url, rows, sha256, bytes }] }`, `Cache-Control: no-cache`; `404 {code:"NO_CATALOG"}` before the first build |
| `GET /api/catalog/chunk/<version>/<n>` | the gzipped NDJSON chunk, `Content-Type: application/gzip`, **no Content-Encoding**, `Cache-Control: public, max-age=31536000, immutable`, `ETag` / `X-Content-SHA256` |
| `GET /api/catalog/delta?since=<version>` | `{ full: false, from, version, schema, builtAt, counts, changed: [rows], removed: [{ t, id }] }`, or `{ full: true, version, schema, reason }` (`tooOld`, `schema`, `tooBig`, `unknownVersion`): download the snapshot. `Cache-Control: no-cache`; `400 {code:"INVALID_INPUT"}` without a whole number, `404 {code:"NO_CATALOG"}` before the first build |

Together they are limited to 60 requests a minute per address (`429 {code:"RATE_LIMITED"}`). The device
decompresses a chunk itself and checks the sha256 of the gzipped bytes against the manifest. Each
line is one row tagged `t`: `form`, `company`, `generic`, then `item` (`src/schemas/catalog.ts`).

## Security notes

- The catalog collections (`medCatalog*`) are global: no `storeId`, read-only for the app, and the
  tenant-isolation test checks the app only ever reads them.
- `medicine.quickAdd` lets a **cashier** create a product (marked for review and uncounted). That
  widens what a pushed cashier op can write, so the server caps it at **50 a day per person**
  (`RATE_LIMITED`) and writes each one to the audit log (when the shop keeps one). The device's proof of the actor (`actorIsProven` in
  `src/server/sync/push.ts`) is what stands between a stolen device and those writes, as for sales.
