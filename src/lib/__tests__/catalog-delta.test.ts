import { describe, expect, it } from "vitest";
import {
  type CatalogChunkRow,
  type CatalogDelta,
  catalogChunkRow,
  catalogDeltaPath,
  catalogDeltaQuerySchema,
  catalogDeltaSchema,
} from "@/schemas/catalog";
import {
  CATALOG_DELTA_MAX_VERSIONS,
  type CatalogChangeList,
  catalogChangeList,
  catalogChanges,
  catalogDeltaApplies,
  catalogUpdateKind,
  planCatalogDelta,
  splitCatalogDelta,
} from "../catalog-delta";

const item = (id: string, brand: string, v = 1): CatalogChunkRow =>
  catalogChunkRow.parse({
    t: "item",
    id,
    v,
    brand,
    companyId: "c1",
    formId: "tab",
    status: "active",
    tok: [brand.toLowerCase()],
  });
const company = (id: string, name: string): CatalogChunkRow =>
  catalogChunkRow.parse({ t: "company", id, name });
const lines = (...rows: CatalogChunkRow[]) =>
  rows.map((r) => JSON.stringify(r));

/** The change lists of versions 1 → 2 → ... for a series of snapshots. */
function listsOf(snapshots: CatalogChunkRow[][], maxRows?: number) {
  return snapshots.slice(1).map((after, i) =>
    catalogChangeList({
      version: i + 2,
      schema: 1,
      previous: { version: i + 1, schema: 1 },
      before: lines(...snapshots[i]),
      after: lines(...after),
      maxRows,
    }),
  );
}
const patch = (d: CatalogDelta) => {
  if (d.full) throw new Error(`full: ${d.reason}`);
  return d;
};

describe("what a build changed", () => {
  it("new, changed and removed rows; field order and empty lines are not changes", () => {
    const { t, id, ...rest } = item("a", "Napa");
    const reordered = JSON.stringify({ ...rest, id, t });
    expect(
      catalogChanges(
        [...lines(item("a", "Napa"), item("b", "Seclo"), item("c", "Ace")), ""],
        [reordered, ...lines(item("b", "Seclo Plus", 2), item("d", "Maxpro"))],
      ),
    ).toEqual({
      changed: [item("b", "Seclo Plus", 2), item("d", "Maxpro")],
      removed: [{ t: "item", id: "c" }],
    });
  });

  it("the same id in two tables is two rows", () => {
    expect(
      catalogChanges(
        lines(item("x", "Napa"), company("x", "Beximco")),
        lines(item("x", "Napa")),
      ),
    ).toEqual({ changed: [], removed: [{ t: "company", id: "x" }] });
  });

  it("too many rows or another row format: marked full, no rows kept", () => {
    const [list] = listsOf([[item("a", "A1")], [item("b", "B1")]], 1);
    expect(list).toMatchObject({ full: true, changed: [], removed: [] });
    expect(
      catalogChangeList({
        version: 2,
        schema: 2,
        previous: { version: 1, schema: 1 },
        before: [],
        after: [],
      }).full,
    ).toBe(true);
  });
});

describe("the server's answer", () => {
  const snapshots = [
    [item("a", "Napa"), item("b", "Seclo"), company("c1", "Beximco")],
    [item("a", "Napa"), item("b", "Seclo X", 2), company("c1", "Beximco")],
    [item("b", "Seclo Y", 3), item("d", "Ace", 3), company("c1", "Bex")],
    [item("a", "Napa", 4), item("d", "Ace", 3), company("c1", "Bex")],
  ];
  const lists = listsOf(snapshots);
  const live = { version: 4, schema: 1, builtAt: "2026-12-01T00:00:00.000Z" };

  it("takes any version exactly to the live snapshot", () => {
    for (let since = 1; since <= 4; since++) {
      const delta = patch(
        planCatalogDelta({ since, live, lists: [...lists].reverse() }),
      );
      expect(catalogDeltaSchema.parse(delta)).toEqual(delta);
      const rows = new Map(
        snapshots[since - 1].map((r) => [`${r.t}:${r.id}`, r]),
      );
      for (const r of delta.changed) rows.set(`${r.t}:${r.id}`, r);
      for (const r of delta.removed) rows.delete(`${r.t}:${r.id}`);
      expect([...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(
        [...snapshots[3]].sort((a, b) => (a.id < b.id ? -1 : 1)),
      );
    }
  });

  it("nothing to do on the live version", () => {
    expect(planCatalogDelta({ since: 4, live, lists })).toMatchObject({
      full: false,
      from: 4,
      version: 4,
      changed: [],
      removed: [],
    });
  });

  it("full when it cannot be exact", () => {
    const reason = (d: CatalogDelta) => (d.full ? d.reason : null);
    expect(reason(planCatalogDelta({ since: 5, live, lists }))).toBe(
      "unknownVersion",
    );
    expect(reason(planCatalogDelta({ since: 0, live, lists }))).toBe(
      "unknownVersion",
    );
    // A gap in the lists.
    expect(
      reason(planCatalogDelta({ since: 1, live, lists: [lists[0], lists[2]] })),
    ).toBe("unknownVersion");
    expect(
      reason(planCatalogDelta({ since: 1, live, lists, maxRows: 2 })),
    ).toBe("tooBig");
    const full: CatalogChangeList = { ...lists[1], full: true, changed: [] };
    expect(
      reason(
        planCatalogDelta({ since: 1, live, lists: [lists[0], full, lists[2]] }),
      ),
    ).toBe("tooBig");
    expect(
      reason(
        planCatalogDelta({ since: 1, live: { ...live, schema: 2 }, lists }),
      ),
    ).toBe("schema");
    expect(
      reason(
        planCatalogDelta({
          since: 1,
          live: { version: 2 + CATALOG_DELTA_MAX_VERSIONS, schema: 1 },
          lists,
        }),
      ),
    ).toBe("tooOld");
  });

  it("a version number may be skipped (a build that failed), as long as the lists join up", () => {
    const delta = planCatalogDelta({
      since: 1,
      live: { version: 3, schema: 1 },
      lists: [{ ...lists[0], version: 3 }],
    });
    expect(delta).toMatchObject({ full: false, from: 1, version: 3 });
  });
});

describe("the device", () => {
  it("none, delta or full", () => {
    const at = (version: number, schema = 1) => ({ version, schema });
    expect(catalogUpdateKind(null, at(3))).toBe("full");
    expect(catalogUpdateKind(at(3), at(3))).toBe("none");
    expect(catalogUpdateKind(at(3), at(9))).toBe("delta");
    expect(catalogUpdateKind(at(3), at(10))).toBe("full");
    expect(catalogUpdateKind(at(3), at(4, 2))).toBe("full");
    expect(catalogUpdateKind(at(3), at(3, 2))).toBe("full");
    expect(catalogUpdateKind(at(9), at(3))).toBe("full");
    expect(catalogUpdateKind({ ...at(3), skipped: 2 }, at(4))).toBe("full");
  });

  it("splits a delta by table and keeps what the shop points at", () => {
    const delta = patch({
      full: false,
      from: 1,
      version: 2,
      schema: 1,
      changed: [item("a", "Napa", 2), company("c1", "Beximco")],
      removed: [
        { t: "item", id: "b" },
        { t: "item", id: "c" },
        { t: "generic", id: "c" },
      ],
    });
    expect(catalogDeltaApplies(delta, { version: 1, schema: 1 })).toBe(true);
    expect(catalogDeltaApplies(delta, { version: 2, schema: 1 })).toBe(false);
    const plan = splitCatalogDelta(delta, new Set(["c"]));
    expect(plan.items.put).toHaveLength(1);
    expect(plan.items.put[0]).not.toHaveProperty("t");
    expect(plan.items.delete).toEqual(["b"]);
    expect(plan.retire).toEqual(["c"]);
    expect(plan.generics).toEqual({ put: [], delete: ["c"] });
    expect(plan.companies.put.map((c) => c.id)).toEqual(["c1"]);
  });

  it("the address and its check", () => {
    const since = new URL(`https://x.test${catalogDeltaPath(12)}`).searchParams;
    expect(
      catalogDeltaQuerySchema.parse({ since: since.get("since") }),
    ).toEqual({ since: 12 });
    for (const bad of ["", "-1", "1.5", "abc", null])
      expect(catalogDeltaQuerySchema.safeParse({ since: bad }).success).toBe(
        false,
      );
  });
});
