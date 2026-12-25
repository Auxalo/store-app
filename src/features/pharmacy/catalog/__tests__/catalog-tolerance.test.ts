import "fake-indexeddb/auto";
import { beforeAll, describe, expect, it } from "vitest";
import { newId } from "@/lib/ids";
import { CATALOG_META, CatalogDB } from "../db";
import {
  clearCatalogMisses,
  noteCatalogMiss,
  readCatalogMisses,
} from "../miss-log";
import { findCatalogItems, searchCatalog, shopGuesses } from "../search";
import { syncCatalog } from "../sync";
import {
  buildSnapshot,
  item,
  KNOWN_ITEMS,
  serve,
  syntheticItems,
} from "./fixtures";

/**
 * Misspelt and Bangla searches (spec Phase 5 §7): tried only when nothing matches as typed, so
 * every ordinary search answers exactly as before. What still finds nothing goes in the miss log.
 */

const OMEP: [string, string] = ["g-omep", "Omeprazole"];
const EXTRA = [
  // Sounds like Seclo; and one named just as a misspelling of it.
  item("i-sicol", "Sicol", "20 mg", "cap", "co-inc", [OMEP]),
  item("i-seklotin", "Seklotin", "10 mg", "tab", "co-inc", []),
];

async function load(items: Parameters<typeof buildSnapshot>[1]) {
  const db = new CatalogDB(`catalog-${newId()}`);
  const snap = buildSnapshot(1, items);
  await syncCatalog(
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
  return db;
}

let db: CatalogDB;
beforeAll(async () => {
  db = await load(KNOWN_ITEMS);
});
const found = async (q: string, on = db) =>
  (await searchCatalog(on, q)).map((h) => [h.item.id, h.stage]);

describe("a misspelt or Bangla search", () => {
  it("'seklo' finds Seclo by its sound, 'নাপা' finds Napa", async () => {
    expect((await found("seklo")).map(([id]) => id)).toEqual([
      "i-seclo20",
      "i-seclo40",
    ]);
    expect((await found("seklo"))[0][1]).toBe("phonetic");
    expect((await found("সেকলো ৪০"))[0]).toEqual(["i-seclo40", "phonetic"]);
    expect((await found("নাপা"))[0]).toEqual(["i-napa", "translit"]);
    expect((await found("নাপা ৫০০ ট্যাবলেট"))[0]).toEqual(["i-napa", "translit"]);
    // The strength still has to match.
    expect((await found("seklo 40")).map(([id]) => id)).toEqual(["i-seclo40"]);
  });

  it("is not guessed at when something matches as typed", async () => {
    const more = await load([...KNOWN_ITEMS, ...EXTRA]);
    expect(await found("seclo", more)).toEqual([
      ["i-seclo20", "exact"],
      ["i-seclo40", "exact"],
    ]);
    expect(await found("seklo", more)).toEqual([["i-seklotin", "exact"]]);
    // Listed by the shop already: found, so no guesses under the divider either.
    expect(
      await searchCatalog(more, "seclo", {
        exclude: new Set(["i-seclo20", "i-seclo40"]),
      }),
    ).toEqual([]);
  });

  it("puts a brand that sounds like it above a generic that does", async () => {
    const more = await load([
      ...KNOWN_ITEMS,
      // Generic "Omeprazole", shorter name: must not come before a brand that sounds the same.
      item("i-omi", "Omepruzol", "20 mg", "cap", "co-inc", []),
    ]);
    expect((await found("omiprezol", more))[0][0]).toBe("i-omi");
    expect((await found("omiprezol", more)).length).toBeGreaterThan(1);
  });

  it("still finds the brand first when thousands of rows sound alike", async () => {
    const more = await load([
      ...syntheticItems(4_000),
      // Read last by its id: only the brand index brings it to the front.
      item("zz-pol", "Parasetol", "500 mg", "tab", "co-sq", []),
    ]);
    // ~prc… is in every paracetamol row (a quarter of them).
    expect((await found("peraceto", more))[0]).toEqual(["zz-pol", "phonetic"]);
  });

  it("a Bangla name on one row does not hide the brand's others", async () => {
    const more = await load(
      KNOWN_ITEMS.map((r) =>
        r.id === "i-napa"
          ? item(
              "i-napa",
              "Napa",
              "500 mg",
              "tab",
              "co-bex",
              [["g-para", "Paracetamol"]],
              {
                brandBn: "নাপা",
                tok: [...(r.tok as string[]), "নাপা"].sort(),
              },
            )
          : r,
      ),
    );
    const bangla = await found("নাপা", more);
    expect(bangla[0]).toEqual(["i-napa", "exact"]);
    expect(bangla.map(([id]) => id).sort()).toEqual(
      (await found("napa", more)).map(([id]) => id).sort(),
    );
    expect(bangla.slice(1).map(([, stage]) => stage)).toEqual([
      "translit",
      "translit",
    ]);
    // Never more than asked for.
    expect(await searchCatalog(more, "নাপা", { limit: 2 })).toHaveLength(2);
    // The shop's own list has Latin names: both are pointed at.
    expect(await shopGuesses(more, "নাপা", new Set(["i-napa-syr"]))).toEqual([
      "i-napa-syr",
    ]);
    expect(await shopGuesses(more, "নাপা", new Set(["i-napa"]))).toEqual([
      "i-napa",
    ]);
  });

  it("linking products compares names as typed only", async () => {
    expect(await findCatalogItems(db, "seklo")).toEqual([]);
    expect((await findCatalogItems(db, "seclo")).length).toBe(2);
  });

  it("points at the shop's own medicine for a word typed wrong", async () => {
    const shop = new Set(["i-seclo20", "i-napa"]);
    expect(await shopGuesses(db, "seklo", shop)).toEqual(["i-seclo20"]);
    expect(await shopGuesses(db, "নাপা", shop)).toEqual(["i-napa"]);
    expect(await shopGuesses(db, "seclo", shop)).toEqual([]);
    expect(await shopGuesses(db, "losektil", shop)).toEqual([]);
    expect(await shopGuesses(db, "seklo", new Set())).toEqual([]);
  });
});

describe("the log of searches that found nothing", () => {
  it("notes what no way of reading the query finds, and nothing else", async () => {
    await clearCatalogMisses(db);
    for (const q of ["napa", "seklo", "নাপা", "n", "8941100500123"])
      await searchCatalog(db, q);
    await searchCatalog(db, "bench only", { logMisses: false });
    expect(await readCatalogMisses(db)).toEqual([]);
    await searchCatalog(db, "Xylomet");
    await searchCatalog(db, "ভিটাফ্লেক্স");
    await searchCatalog(db, "xylomet");
    expect((await readCatalogMisses(db)).map(({ q, n }) => [q, n])).toEqual([
      ["xylomet", 2],
      ["ভিটাফ্লেক্স", 1],
    ]);
    await clearCatalogMisses(db);
    expect(await readCatalogMisses(db)).toEqual([]);
  });

  it("keeps the last 200, and nothing before a catalog is downloaded", async () => {
    for (let i = 0; i < 205; i++)
      await noteCatalogMiss(db, `zq${i} word`, i * 60_000);
    const log = await readCatalogMisses(db);
    expect(log).toHaveLength(200);
    expect(log[0].q).toBe("zq204 word");
    const empty = new CatalogDB(`catalog-${newId()}`);
    await searchCatalog(empty, "napa");
    expect(await empty.meta.get(CATALOG_META.misses)).toBeUndefined();
  });
});
