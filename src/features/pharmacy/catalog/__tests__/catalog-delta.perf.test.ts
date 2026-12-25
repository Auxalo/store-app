import "fake-indexeddb/auto";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CatalogDB, readCatalogState } from "../db";
import { searchCatalog } from "../search";
import { syncCatalog } from "../sync";
import {
  buildSnapshot,
  deltaBetween,
  item,
  KNOWN_ITEMS,
  type Snapshot,
  serve,
  syntheticItems,
} from "./fixtures";
import { indexDeletes } from "./indexed-deletes";

/**
 * A month's changes (300 rows) applied to a catalog of about the registry's size: in place, under
 * 2 seconds (spec Phase 5, acceptance). Run on fake-indexeddb with its index deletes corrected
 * (indexed-deletes.ts): as it comes, replacing one row walks every entry of every index, and the
 * time (about 90 s here) says nothing about a browser (Chromium on a PC: about 40 ms).
 */
describe("catalog delta speed", () => {
  it("applies 300 changed rows to 30,000 in under 2 s", async () => {
    const db = new CatalogDB(`catalog-delta-perf-${randomUUID()}`);
    const rows = [...KNOWN_ITEMS, ...syntheticItems(30_000)];
    const changed = rows.map((row, i) =>
      // 250 renamed, 25 dropped below, 25 new.
      i >= 1000 && i < 1250
        ? {
            ...item(
              row.id,
              `Fresh${i}`,
              String(row.strength),
              String(row.formId),
              String(row.companyId),
              [["g-omep", "Omeprazole"]],
            ),
            v: 2,
          }
        : row,
    );
    changed.splice(5000, 25);
    for (let i = 0; i < 25; i++)
      changed.push(item(`n-${i}`, `Newmed${i}`, "10 mg", "tab", "co-sq", []));
    const v1 = buildSnapshot(1, rows);
    const v2 = buildSnapshot(2, changed);
    const delta = deltaBetween([v1, v2])(1);
    if (delta.full) throw new Error("expected a delta");
    expect(delta.changed.length + delta.removed.length).toBe(300);

    const run = (snap: Snapshot) => {
      const served = serve(() => snap, { delta: () => delta });
      return syncCatalog(
        { force: true },
        {
          db,
          fetch: served.fetch,
          referencedIds: async () => [],
          idle: async () => {},
          env: () => ({ saveData: false }),
          report: () => {},
        },
      ).then((result) => ({ result, asked: served.asked }));
    };
    await run(v1);
    indexDeletes(db);
    const started = performance.now();
    const { result, asked } = await run(v2);
    const ms = performance.now() - started;
    console.info(`catalog delta of 300 rows ${Math.round(ms)}ms`);
    expect(result).toEqual({
      status: "updated",
      version: 2,
      items: rows.length,
    });
    expect(asked.some((u) => u.includes("/chunk/"))).toBe(false);
    expect(ms).toBeLessThan(2000);
    expect(await readCatalogState(db)).toMatchObject({
      version: 2,
      deltaFrom: 1,
    });
    expect((await searchCatalog(db, "fresh1100"))[0]?.item.id).toBe(
      rows[1100].id,
    );
    // The indexes hold the new words only: the old ones are gone with the old rows.
    const old = String(rows[1100].brand).toLowerCase();
    expect(
      (await db.items.where("bw").equals(old).primaryKeys()).includes(
        rows[1100].id,
      ),
    ).toBe(false);
    expect(await db.items.get(rows[5000].id)).toBeUndefined();
  }, 120_000);
});
