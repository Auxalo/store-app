import { type CatalogDB, getCatalogDb } from "./db";
import { searchCatalog } from "./search";

/**
 * The on-device catalog search benchmark (plan §4.5: under 50 ms on a mid-range Android). Node's
 * fake IndexedDB says nothing about a phone, so this is run by hand on one; see bench.md next to
 * this file. Each query runs `rounds` times; the median and the worst are reported.
 */
export const BENCH_QUERIES = [
  "napa 500",
  "omeprazole 20 cap",
  "na",
  "500 sec",
  "napa ৫০০",
  "azithromycin",
  "ceftriaxone inj",
  "fexo 120",
  "নাপা",
  "seklo",
];

export interface BenchRow {
  query: string;
  hits: number;
  medianMs: number;
  worstMs: number;
}

export async function benchCatalogSearch(
  queries: string[] = BENCH_QUERIES,
  rounds = 7,
  db: CatalogDB = getCatalogDb(),
): Promise<BenchRow[]> {
  const rows: BenchRow[] = [];
  for (const query of queries) {
    const times: number[] = [];
    let hits = 0;
    for (let i = 0; i < rounds; i++) {
      const start = performance.now();
      hits = (await searchCatalog(db, query, { logMisses: false })).length;
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    rows.push({
      query,
      hits,
      medianMs: Math.round(times[Math.floor(times.length / 2)] * 10) / 10,
      worstMs: Math.round(times[times.length - 1] * 10) / 10,
    });
  }
  return rows;
}
