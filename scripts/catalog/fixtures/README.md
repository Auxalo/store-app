# Catalog test fixture — TEST DATA ONLY

`test-medicines.ocl.json` is a small, hand-written list of 31 well-known Bangladeshi medicines in the
shape of the DGHS OCL registry concepts (`extras`: `company`, `dar_number`, `trade_name`,
`dosage_form`, `dar_quality_flag`, `generic_content_raw`). It was typed by hand for the tests and for
trying the pipeline locally:

- The DAR numbers (`FIXTURE-0001-00`, ...) are made up.
- Strengths and forms are plausible, not checked against the registry. There are no prices.
- `overrides.json` marks Neoceptin R as banned and Moxacil as recalled (batches MX2301, MX2302).
  That is test data, not their real regulatory status.

None of it was copied from any other source. Never use it as the real catalog: the real import is
`pnpm catalog:build` against the registry (docs/CATALOG.md).

    pnpm catalog:build --from scripts/catalog/fixtures
