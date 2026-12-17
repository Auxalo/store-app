# On-device catalog search benchmark (manual, Phase 1C acceptance)

Node tests (fake-indexeddb) only show that search does not get slower as code changes; they do not
show how fast it is on a phone. The acceptance target is **under 50 ms per query on a mid-range
Android** (reference: a 2021–2022 phone with 4 GB RAM, e.g. Samsung Galaxy A12/A13, Chrome stable).

## Set-up

1. Build a full catalog on a staging database: `pnpm catalog:build` (the real registry, about 30–40k
   items), or for a quick look `pnpm catalog:build --from scripts/catalog/fixtures`.
2. Start the app against that database and open it on the phone over the LAN
   (`pnpm dev -H 0.0.0.0`, then `http://<pc-ip>:3000`), or use the staging deployment.
3. Sign in to a **pharmacy** shop and wait until Customize → ওষুধের তালিকা shows the catalog as
   downloaded (version and size). Note the download time (target: under 60 s on 4G for ~30k items).
4. Connect the phone to a PC: `chrome://inspect` → the page → Console.

## Run

Paste into the console. Once the catalog code has loaded (after login on a pharmacy shop) the page
has `window.hishabCatalogBench` (src/features/pharmacy/catalog/bench.ts; see the `bench.md` next to
it), which runs a fixed set of queries ("napa", "napa 500", "omeprazole 20 cap", numbers first,
Bangla digits, ...) several rounds each and returns the median and worst time per query:

```js
console.table(await window.hishabCatalogBench());
// your own queries and rounds:
console.table(await window.hishabCatalogBench(["seclo 20", "azith 500", "500"], 20));
```

## Record

| Date | Phone | Chrome | Items | Download (4G) | Median (worst) | Slowest query |
|------|-------|--------|-------|---------------|----------------|---------------|
|      |       |        |       |               |                |               |

If the median of any query is above 50 ms, keep a compact in-memory prefix index of `tok` after load
(plan §4.5) and measure again.
