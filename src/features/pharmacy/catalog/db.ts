import Dexie, { type EntityTable } from "dexie";
import type {
  CatalogCompanyRow,
  CatalogFormRow,
  CatalogGenericRow,
  CatalogItemRow,
  CatalogMetaRow,
} from "@/db/local/types";
import { CATALOG_DB_NAME } from "@/lib/catalog";
import { CATALOG_META, type CatalogState, type StagingState } from "./keys";

export { CATALOG_META, type CatalogState, type StagingState } from "./keys";

/**
 * A catalog row as kept on this device: the shipped row plus `bw`, its brand words and how they
 * sound ("seclo", "~scl"; worked out on import, never shipped), so a broad query ("na", or a
 * misspelt one looked up as "~np") can find brand matches by index instead of reading every row
 * that has a word starting with it.
 */
export type DeviceCatalogItem = CatalogItemRow & { bw?: string[] };

/**
 * The medicine catalog on this device (plan §4.4): its own IndexedDB database, so that
 *   - signing out (clearShopData) keeps it: it is public registry data, the same for every shop,
 *     and the next shop to sign in on this phone does not download 1.5 MB again;
 *   - a big import never holds a write transaction over the shop's tables (a sale is never kept
 *     waiting by the catalog).
 * "Clear all data" in the device settings deletes it (src/db/local/wipe.ts clearDeviceData).
 *
 * Live tables (`items`, `generics`, `companies`, `forms`) are what search reads. A download goes
 * into the `stage*` tables chunk by chunk (it can stop and resume: `meta.staging`), and is swapped
 * into the live tables in ONE transaction when complete, so search never goes blank and never
 * sees half a catalog (src/features/pharmacy/catalog/sync.ts). A small update (a delta) is written
 * straight into the live tables, also in one transaction.
 */
export class CatalogDB extends Dexie {
  items!: EntityTable<DeviceCatalogItem, "id">;
  generics!: EntityTable<CatalogGenericRow, "id">;
  companies!: EntityTable<CatalogCompanyRow, "id">;
  forms!: EntityTable<CatalogFormRow, "id">;
  meta!: EntityTable<CatalogMetaRow, "key">;
  stageItems!: EntityTable<DeviceCatalogItem, "id">;
  stageGenerics!: EntityTable<CatalogGenericRow, "id">;
  stageCompanies!: EntityTable<CatalogCompanyRow, "id">;
  stageForms!: EntityTable<CatalogFormRow, "id">;

  constructor(name: string = CATALOG_DB_NAME) {
    super(name);
    this.version(1).stores({
      items: "id, *tok, companyId, *genericIds, status, *bw",
      generics: "id, *tok",
      companies: "id",
      forms: "id",
      meta: "key",
      // Staging: the same rows, indexed only by id (indexes are built once, on the swap).
      stageItems: "id",
      stageGenerics: "id",
      stageCompanies: "id",
      stageForms: "id",
    });
  }
}

let instance: CatalogDB | null = null;

/** The device's catalog database (opened lazily: a grocery shop never opens it). */
export function getCatalogDb(): CatalogDB {
  if (!instance) instance = new CatalogDB();
  return instance;
}

/** Deletes the catalog from this device ("clear all data"). The next pharmacy login downloads it. */
export async function deleteCatalogDb(): Promise<void> {
  if (instance) {
    instance.close();
    instance = null;
  }
  await Dexie.delete(CATALOG_DB_NAME);
}

export async function readCatalogState(
  db: CatalogDB,
): Promise<CatalogState | null> {
  const row = await db.meta.get(CATALOG_META.state);
  return (row?.value as CatalogState | undefined) ?? null;
}

export async function readStagingState(
  db: CatalogDB,
): Promise<StagingState | null> {
  const row = await db.meta.get(CATALOG_META.staging);
  return (row?.value as StagingState | undefined) ?? null;
}
