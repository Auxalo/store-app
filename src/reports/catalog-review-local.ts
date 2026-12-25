import type { StoreDB } from "@/db/local/db";
import { catalogReviewKinds, catalogReviewRows } from "@/lib/catalog-review";
import type { CatalogReviewReport } from "./catalog-review";

/** The "not in catalog" review list, read from this device (offline mode). */
export async function loadCatalogReview(
  db: StoreDB,
): Promise<CatalogReviewReport> {
  const pharmacy = await db.pharmacyProducts
    .filter((ph) => !ph.deletedAt && catalogReviewKinds(ph).length > 0)
    .toArray();
  const products = (
    await db.products.bulkGet(pharmacy.map((ph) => ph.productId))
  ).filter((p) => !!p);
  return { rows: catalogReviewRows(products, pharmacy) };
}
