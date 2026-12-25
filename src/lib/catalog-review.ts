import type { PharmacyProduct, Product } from "@/db/local/types";

/**
 * The "not in catalog" review (plan §10, §11 "Unregistered medicines"): medicines someone should
 * look at. Nothing here blocks a sale.
 *   - custom: made by hand, not linked to the catalog ("তালিকায় নেই"), so possibly unregistered;
 *   - quickAdd: added by a cashier at the counter, waiting for a manager's check (`review`).
 * Each can be linked to a catalog medicine, or approved: what approving saves is
 * {@link approveReview}, a `medicine.update` like any other edit.
 */
export type CatalogReviewKind = "custom" | "quickAdd";

export interface CatalogReviewRow {
  productId: string;
  name: string;
  nameBn: string;
  stock: number;
  /** Why it is listed (a custom medicine waiting for a check is both). */
  kinds: CatalogReviewKind[];
  catalogId: string | null;
  generic: string;
  company: string;
  createdAt: string;
  createdBy: string;
}

type ReviewProduct = Pick<Product, "id" | "name" | "stock" | "isActive"> &
  Partial<Pick<Product, "nameBn" | "replacedBy" | "deletedAt">>;
type ReviewPharmacy = Pick<PharmacyProduct, "productId" | "catalogId"> &
  Partial<
    Pick<
      PharmacyProduct,
      | "review"
      | "customOk"
      | "generic"
      | "company"
      | "createdAt"
      | "createdBy"
      | "deletedAt"
    >
  >;

/** Why a medicine needs a look (none: it does not). */
export function catalogReviewKinds(
  ph: Pick<ReviewPharmacy, "catalogId" | "review" | "customOk">,
): CatalogReviewKind[] {
  const kinds: CatalogReviewKind[] = [];
  if (!ph.catalogId && !ph.customOk) kinds.push("custom");
  if (ph.review) kinds.push("quickAdd");
  return kinds;
}

/**
 * The review list, newest first. Products of other kinds (no pharmacy record), deleted, hidden or
 * replaced ones are left out.
 */
export function catalogReviewRows(
  products: readonly ReviewProduct[],
  pharmacy: readonly ReviewPharmacy[],
): CatalogReviewRow[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const rows: CatalogReviewRow[] = [];
  for (const ph of pharmacy) {
    if (ph.deletedAt) continue;
    const kinds = catalogReviewKinds(ph);
    const p = byId.get(ph.productId);
    if (!kinds.length || !p) continue;
    if (p.deletedAt || p.replacedBy || p.isActive === false) continue;
    rows.push({
      productId: p.id,
      name: p.name,
      nameBn: p.nameBn ?? "",
      stock: p.stock,
      kinds,
      catalogId: ph.catalogId,
      generic: ph.generic ?? "",
      company: ph.company ?? "",
      createdAt: ph.createdAt ?? "",
      createdBy: ph.createdBy ?? "",
    });
  }
  return rows.sort((a, b) =>
    a.createdAt !== b.createdAt
      ? a.createdAt < b.createdAt
        ? 1
        : -1
      : a.productId < b.productId
        ? -1
        : 1,
  );
}

/** What "approve" saves (`medicine.update`'s `pharmacy`): looked at, and right as it is. */
export const approveReview = (row: Pick<CatalogReviewRow, "kinds">) => ({
  ...(row.kinds.includes("custom") ? { customOk: true } : {}),
  ...(row.kinds.includes("quickAdd") ? { review: false } : {}),
});
