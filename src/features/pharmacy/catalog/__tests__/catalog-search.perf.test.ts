import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CatalogDB } from "../db";
import { searchCatalog } from "../search";
import { syncCatalog } from "../sync";
import { buildSnapshot, KNOWN_ITEMS, serve, syntheticItems } from "./fixtures";

/**
 * The catalog at about the registry's size (≈30,000 synthetic medicines + the known ones), imported
 * through the real download path (2,000-row gzipped chunks) and searched. fake-indexeddb in Node is
 * far slower than IndexedDB on a phone, so this only guards against a slow design (a full scan, a
 * query per row); the on-device target (< 50 ms on a mid-range Android) is measured by hand, see
 * scripts/catalog/bench.md.
 */
describe("catalog search speed", () => {
  it("imports 30,000 rows and answers typical queries quickly", async () => {
    const db = new CatalogDB(`catalog-perf-${randomUUID()}`);
    const snap = buildSnapshot(1, [...KNOWN_ITEMS, ...syntheticItems(30_000)]);
    const started = performance.now();
    const result = await syncCatalog(
      {},
      {
        db,
        fetch: serve(() => snap).fetch,
        referencedIds: async () => [],
        idle: async () => {},
        env: () => ({ saveData: false }),
        report: () => {},
      },
    );
    const importMs = performance.now() - started;
    expect(result).toMatchObject({ status: "updated" });
    expect(await db.items.count()).toBe(30_000 + KNOWN_ITEMS.length);

    const timed = async (label: string, q: string) => {
      let best = Number.POSITIVE_INFINITY;
      let hits = 0;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        hits = (await searchCatalog(db, q)).length;
        best = Math.min(best, performance.now() - start);
      }
      return { label, ms: best, hits };
    };
    const results = [
      await timed("brand + strength", "napa 500"),
      await timed("generic + strength + form", "omeprazole 20 cap"),
      await timed("two letters", "na"),
      await timed("number first", "500 sec"),
      await timed("bangla digits", "napa ৫০০"),
      await timed("synthetic brand", "naseclo"),
    ];
    console.info(
      `catalog import ${Math.round(importMs)}ms; ${results
        .map((r) => `${r.label} ${Math.round(r.ms)}ms (${r.hits})`)
        .join(", ")}`,
    );
    for (const { label, ms } of results)
      expect(ms, `${label} took ${Math.round(ms)}ms`).toBeLessThan(600);
    expect((await searchCatalog(db, "napa 500"))[0]?.item.id).toBe("i-napa");
  }, 120_000);
});
