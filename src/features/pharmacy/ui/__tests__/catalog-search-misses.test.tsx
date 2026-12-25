// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KNOWN_ITEMS } from "../../catalog/__tests__/fixtures";
import { getCatalogDb } from "../../catalog/db";
import { clearCatalogMisses, readCatalogMisses } from "../../catalog/miss-log";
import { useCatalogSearch } from "../catalog-ui";

/** Which searches on a screen are noted as found nowhere: only those the shop's list missed too. */

beforeAll(async () => {
  const db = getCatalogDb();
  await db.items.bulkPut(KNOWN_ITEMS.map(({ t: _t, ...r }) => r) as never);
  await db.meta.put({ key: "state", value: { version: 1, items: 1 } });
});
beforeEach(() => clearCatalogMisses(getCatalogDb()));
afterEach(cleanup);

const misses = async () =>
  (await readCatalogMisses(getCatalogDb())).map((m) => m.q);
const later = () => new Promise((resolve) => setTimeout(resolve, 800));
type Props = { q: string; shopFound?: boolean | null };
const search = (initialProps: Props) =>
  renderHook(({ q, shopFound }: Props) => useCatalogSearch(q, { shopFound }), {
    initialProps,
  });

describe("the miss log of a search with the shop's own list beside it", () => {
  it("a soap the shop sells is no miss; one nobody has is, once", async () => {
    const { result, rerender } = search({ q: "lux soap", shopFound: true });
    await waitFor(() => expect(result.current.hits).toEqual([]));
    await later();
    expect(await misses()).toEqual([]);

    // The shop's list still looks: not yet known.
    rerender({ q: "xylomet", shopFound: null });
    await later();
    expect(await misses()).toEqual([]);
    rerender({ q: "xylomet", shopFound: false });
    await waitFor(async () => expect(await misses()).toEqual(["xylomet"]));
    rerender({ q: "xylomet", shopFound: null });
    rerender({ q: "xylomet", shopFound: false });
    await later();
    expect((await readCatalogMisses(getCatalogDb()))[0].n).toBe(1);
  });

  it("without such a list, what the catalog does not have is", async () => {
    const { result, rerender } = search({ q: "napa" });
    await waitFor(() => expect(result.current.hits?.length).toBeGreaterThan(0));
    rerender({ q: "vitaflex" });
    await waitFor(async () => expect(await misses()).toEqual(["vitaflex"]));
  });
});
