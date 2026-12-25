import "fake-indexeddb/auto";
import Dexie from "dexie";
import { expect, it } from "vitest";
import {
  CATALOG_META,
  deleteCatalogDb,
  getCatalogDb,
} from "@/features/pharmacy/catalog/db";
import {
  noteCatalogMiss,
  readCatalogMisses,
} from "@/features/pharmacy/catalog/miss-log";
import { CATALOG_DB_NAME } from "@/lib/catalog";
import { newId } from "@/lib/ids";
import { StoreDB } from "../db";
import { clearShopData } from "../wipe";

it("signing out keeps the catalog but not what this shop searched for in it", async () => {
  const catalog = getCatalogDb();
  await catalog.meta.put({ key: CATALOG_META.state, value: { version: 3 } });
  await catalog.companies.put({ id: "co-1", name: "Square" } as never);
  await noteCatalogMiss(catalog, "zzqq");
  expect(await readCatalogMisses(catalog)).toHaveLength(1);

  await clearShopData(new StoreDB(`shop-${newId()}`));
  expect(await readCatalogMisses(catalog)).toEqual([]);
  expect(await catalog.companies.count()).toBe(1);
  expect((await catalog.meta.get(CATALOG_META.state))?.value).toEqual({
    version: 3,
  });
});

it("makes no catalog database on a grocery's device", async () => {
  await deleteCatalogDb();
  await clearShopData(new StoreDB(`shop-${newId()}`));
  expect(await Dexie.exists(CATALOG_DB_NAME)).toBe(false);
});
