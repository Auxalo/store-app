# Catalog search: on-device benchmark

Target (plan §4.5): a catalog query answers in **under 50 ms** on a mid-range Android phone
(e.g. a Redmi / Samsung A-series, 4 GB RAM, Chrome), with the full catalog (~40,000 items).

The Node test (`catalog-search.perf.test.ts`, `pnpm test:perf`) runs on fake IndexedDB and only
guards against a slow design. This is the real check, run by hand before a release that touches
`search.ts` or the catalog schema.

1. Sign in to a **pharmacy** shop on the phone and wait until the catalog page says it is
   downloaded (version and item count shown).
2. Connect the phone by USB, open `chrome://inspect` on a computer, and inspect the app's tab.
3. In the console:

   ```js
   console.table(await window.hishabCatalogBench())
   ```

   (`benchCatalogSearch` in `bench.ts`; it is put on `window` once the catalog code has loaded,
   which happens after login on a pharmacy shop.) Optional arguments: a list of queries and the
   number of rounds, e.g. `hishabCatalogBench(["seclo 20"], 20)`.
4. Every `medianMs` should be under 50. Write the phone model and the numbers in the PR.

If a query misses the target, the plan's fallback is a compact in-memory prefix index of `tok`
built after load (see `candidateRows` in `search.ts` for where it would plug in).
