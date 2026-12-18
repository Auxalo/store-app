import type { StoreDB } from "@/db/local/db";
import type { PharmacyProduct, Product } from "@/db/local/types";
import { medicineName } from "@/lib/catalog";
import {
  acceptedBoxBase,
  type CatalogUpdate,
  catalogUpdateOf,
  productPackFacts,
} from "@/lib/catalog-updates";
import type { PackLevel } from "@/lib/packs";
import type { CatalogDB } from "./db";

/**
 * Catalog changes for medicines the shop stocks (plan §4.7, Phase 2), worked out on the device
 * against its downloaded catalog: a new brand name or box count shows "আপডেট আছে" for the owner to
 * accept; a new strip size says to add it as a separate product. Generic, company and form text and
 * the rx class are read live from the catalog and need nothing here. Read outside any shop
 * transaction (the catalog is its own database).
 */

/** A stocked medicine as the badge reads it. */
export interface MedicineForUpdate {
  product: Pick<Product, "id" | "name" | "packs">;
  ph: Pick<PharmacyProduct, "catalogId" | "catalogSeenV">;
}

/** A badge, with the catalog's name for the medicine (what accepting a brand change sets). */
export interface MedicineUpdate extends CatalogUpdate {
  productId: string;
  catalogId: string;
  /** The catalog's name for it ("{brand} {strength} {form}"). */
  catalogName: string;
}

/** The catalog's names for these items ("{brand} {strength} {form}"), by catalog id. */
async function catalogNames(
  catalog: CatalogDB,
  items: ReadonlyArray<{
    id: string;
    brand: string;
    strength: string;
    formId: string;
  }>,
): Promise<Map<string, string>> {
  const forms = await catalog.forms.bulkGet([
    ...new Set(items.map((i) => i.formId)),
  ]);
  const abbr = new Map(
    forms.filter((f) => !!f).map((f) => [f?.id, f?.abbr] as const),
  );
  return new Map(
    items.map((item) => [
      item.id,
      medicineName({
        brand: item.brand,
        strength: item.strength,
        formAbbr: abbr.get(item.formId),
      }),
    ]),
  );
}

/** The badges of these medicines, by product id (none: nothing to show). */
export async function catalogUpdatesFor(
  catalog: CatalogDB,
  medicines: readonly MedicineForUpdate[],
): Promise<Map<string, MedicineUpdate>> {
  const out = new Map<string, MedicineUpdate>();
  const linked = medicines.filter((m) => !!m.ph.catalogId);
  if (linked.length === 0) return out;
  try {
    const items = await catalog.items.bulkGet(
      linked.map((m) => m.ph.catalogId as string),
    );
    const names = await catalogNames(
      catalog,
      items.filter((i) => !!i),
    );
    linked.forEach((m, i) => {
      const item = items[i];
      if (!item) return;
      const update = catalogUpdateOf({
        product: m.product,
        catalogSeenV: m.ph.catalogSeenV,
        item,
      });
      if (!update) return;
      out.set(m.product.id, {
        ...update,
        productId: m.product.id,
        catalogId: item.id,
        catalogName: names.get(item.id) ?? item.brand,
      });
    });
  } catch {
    // No catalog on this device (blocked storage): no badges.
  }
  return out;
}

/**
 * The server's badges (online mode: `/api/reports/catalog-updates`, worked out by the same rule)
 * with the catalog's name for each from this device's catalog (the brand alone when it has none).
 */
export async function withCatalogNames(
  catalog: CatalogDB,
  rows: ReadonlyArray<{
    productId: string;
    catalogId: string;
    update: CatalogUpdate;
  }>,
): Promise<Map<string, MedicineUpdate>> {
  let names = new Map<string, string>();
  try {
    const items = await catalog.items.bulkGet(rows.map((r) => r.catalogId));
    names = await catalogNames(
      catalog,
      items.filter((i) => !!i),
    );
  } catch {
    // No catalog on this device: the brand stands for the name.
  }
  return new Map(
    rows.map((r) => [
      r.productId,
      {
        ...r.update,
        productId: r.productId,
        catalogId: r.catalogId,
        catalogName: names.get(r.catalogId) ?? r.update.brand?.to ?? "",
      },
    ]),
  );
}

/**
 * Every badge in the shop, from this device's records (offline mode; online mode gathers the same
 * medicines from the server and calls catalogUpdatesFor). Deleted and inactive products show none.
 */
export async function localCatalogUpdates(
  shop: StoreDB,
  catalog: CatalogDB,
): Promise<Map<string, MedicineUpdate>> {
  const records = (
    await shop.pharmacyProducts.where("catalogId").above("").toArray()
  ).filter((r) => !r.deletedAt);
  if (records.length === 0) return new Map();
  const products = await shop.products.bulkGet(records.map((r) => r.productId));
  const medicines: MedicineForUpdate[] = [];
  records.forEach((ph, i) => {
    const product = products[i];
    if (product && !product.deletedAt && product.isActive !== false)
      medicines.push({ product, ph });
  });
  return catalogUpdatesFor(catalog, medicines);
}

/**
 * What accepting a badge changes (sent as `medicine.update`): the brand's new name, the box level
 * for future purchases (old batches keep their own `boxBase`, N19), and the catalog version seen,
 * so the badge goes. A strip-size change is never applied (add it as a separate product); accepting
 * it only hides the badge.
 */
export function acceptCatalogUpdate(
  product: Pick<Product, "name" | "packs">,
  update: MedicineUpdate,
): {
  changes: { name?: string; packs?: PackLevel[] };
  pharmacy: { catalogSeenV: number };
} {
  const changes: { name?: string; packs?: PackLevel[] } = {};
  if (update.brand && update.catalogName && update.catalogName !== product.name)
    changes.name = update.catalogName;
  if (update.box) {
    const { strip } = productPackFacts(product.packs);
    if (strip)
      changes.packs = (product.packs ?? []).map((level) =>
        level.unit === "box"
          ? { ...level, base: acceptedBoxBase(strip, update.box?.to ?? 1) }
          : { ...level },
      );
  }
  return { changes, pharmacy: { catalogSeenV: update.v } };
}
