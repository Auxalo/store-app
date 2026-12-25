import type { CatalogReviewRow } from "@/lib/catalog-review";

/**
 * The "not in catalog" review list (plan §10, Phase 5): what the device works out itself
 * (catalog-review-local.ts) and the online answer (`GET /api/reports/catalog-review`). Both hand
 * their records to `catalogReviewRows` (src/lib/catalog-review.ts), newest first.
 */
export interface CatalogReviewReport {
  rows: CatalogReviewRow[];
}
