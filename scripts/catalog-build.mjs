// pnpm catalog:build — builds a new medicine catalog version (see docs/CATALOG.md and
// scripts/catalog/build.ts). Example with the test fixture:
//   pnpm catalog:build --from scripts/catalog/fixtures
import { runTs } from "./lib/run-ts.mjs";

await runTs("scripts/catalog/build.ts");
