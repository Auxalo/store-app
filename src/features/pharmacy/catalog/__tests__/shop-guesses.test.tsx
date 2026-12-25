// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeAll, describe, expect, it } from "vitest";
import { useDataModeStore } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import { getCatalogDb } from "../db";
import { searchCatalog } from "../search";
import { useCatalogMisses } from "../use-miss-log";
import { useShopGuesses } from "../use-shop-guesses";
import { KNOWN_ITEMS } from "./fixtures";

/** "Did you mean": the shop's own Seclo for "seklo", on a device in offline mode. */

const client = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

beforeAll(async () => {
  useDataModeStore.getState().set("offline");
  const catalog = getCatalogDb();
  await catalog.items.bulkPut(KNOWN_ITEMS.map(({ t: _t, ...r }) => r) as never);
  await catalog.meta.put({ key: "state", value: { version: 1 } });
  const db = getLocalDb();
  await db.products.put({
    id: "p-seclo",
    name: "Seclo 20",
    isActive: true,
  } as never);
  await db.pharmacyProducts.put({
    id: "p-seclo:ph",
    productId: "p-seclo",
    catalogId: "i-seclo20",
  } as never);
});

describe("the shop's own medicines for a misspelt search", () => {
  it("follows the query; nothing when it matches as typed", async () => {
    const { result, rerender } = renderHook(({ q }) => useShopGuesses(q), {
      initialProps: { q: "seklo" },
      wrapper,
    });
    await waitFor(() =>
      expect(result.current?.map((p) => p.name)).toEqual(["Seclo 20"]),
    );
    rerender({ q: "seclo" });
    await waitFor(() => expect(result.current).toEqual([]));
    rerender({ q: "সেকলো" });
    await waitFor(() => expect(result.current).toHaveLength(1));
  });

  it("switched off, it answers nothing", async () => {
    const { result } = renderHook(
      () => useShopGuesses("seklo", { enabled: false }),
      { wrapper },
    );
    expect(result.current).toBeUndefined();
  });

  it("the miss log on screen updates by itself", async () => {
    const { result } = renderHook(() => useCatalogMisses());
    await waitFor(() => expect(result.current).toEqual([]));
    await searchCatalog(getCatalogDb(), "Xylomet");
    await waitFor(() =>
      expect(result.current?.map((m) => m.q)).toEqual(["xylomet"]),
    );
  });
});
