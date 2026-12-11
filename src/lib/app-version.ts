/** Version of this build, injected from package.json by next.config.ts. */
export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0";

/**
 * Oldest client the server still accepts operations from. Raise it only together with a change
 * that makes older queued operations unreadable (the client keeps its queue and asks to update).
 */
export const MIN_APP_VERSION = "0.1.0";

/**
 * Oldest client that understands batches (expiry, batch allocations on sale lines, batch-aware
 * returns). Enforced on push and pull only for shops that use batches or pharmacy data
 * (`stores.usesBatches` / `stores.hasPharmacyData`); a grocery shop accepts any client from
 * MIN_APP_VERSION on.
 */
export const MIN_BATCH_APP_VERSION = "0.3.0";
