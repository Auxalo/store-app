import type { QueryClient } from "@tanstack/react-query";
import type { WireChange } from "@/schemas/sync";

/** Collections that make up a report (sales, money in and out, stock). */
const REPORT_SOURCES = new Set([
  "sales",
  "purchases",
  "expenses",
  "payments",
  "returns",
  "stockMovements",
  "products",
]);

const RESOURCES = new Set([
  "products",
  "customers",
  "suppliers",
  "sales",
  "purchases",
  "expenses",
  "payments",
  "returns",
  "stockMovements",
  "batches",
  "pharmacyProducts",
  "rxRecords",
  "shortList",
]);

type Key = readonly unknown[];

/** An open return record that settlements may hang off (a company return, src/lib/company-returns.ts). */
const settledLater = (data: unknown) =>
  (data as { record?: { settlement?: string } } | undefined)?.record
    ?.settlement === "later";

/**
 * After a save, bring the screens up to date with the least work.
 *   - The records the server returned go straight into the cache, so a receipt or a detail page
 *     shows at once without asking again.
 *   - Only the lists, totals and reports that those records belong to are marked out of date (a
 *     sale touches sales, products, customers and reports; it does not touch expenses). Marking
 *     does not wait for the refetch: the screen shows what it has and updates a moment later.
 */
export function applyResultToCache(
  client: QueryClient,
  changes: WireChange[],
): void {
  const touched = new Set(changes.map((c) => c.collection as string));

  // 1. The records themselves.
  for (const change of changes) {
    if (!RESOURCES.has(change.collection)) continue;
    const doc = change.doc as unknown as { id?: string };
    if (!doc.id) continue;
    const key: Key = ["data", "record", change.collection, doc.id];
    const old = client.getQueryData<{
      record: Record<string, unknown>;
      extra: Record<string, unknown[]>;
    }>(key);
    // A record that is not open yet is stored too (a new sale: the receipt is about to ask for it).
    client.setQueryData(key, {
      record: { ...(old?.record ?? {}), ...(doc as Record<string, unknown>) },
      extra: old?.extra ?? {},
    });
  }

  // 2. What is now out of date.
  client.invalidateQueries({
    refetchType: "active",
    predicate: (query) => {
      const [root, kind, resource] = query.queryKey as string[];
      if (root !== "data") return false;
      switch (kind) {
        case "list":
        case "totals":
          return touched.has(resource);
        case "record":
          // The record itself was just replaced above; what hangs off it may have changed.
          return (
            ((resource === "customers" || resource === "suppliers") &&
              touched.has("ledgerEntries")) ||
            (resource === "products" &&
              (touched.has("stockMovements") ||
                touched.has("batches") ||
                touched.has("pharmacyProducts"))) ||
            ((resource === "sales" || resource === "purchases") &&
              touched.has("returns")) ||
            // (A company return's own page lists its settlements, which are `returns` records. No
            // other return has any: it was replaced above and is not asked for again.)
            (resource === "returns" &&
              touched.has("returns") &&
              settledLater(query.state.data)) ||
            (resource === "sales" && touched.has("rxRecords"))
          );
        case "categories":
          return touched.has("categories");
        case "summary":
        case "money":
          return [...touched].some((c) => REPORT_SOURCES.has(c));
        case "profit":
          return [...touched].some((c) => REPORT_SOURCES.has(c));
        case "catalog-updates":
          return touched.has("products") || touched.has("pharmacyProducts");
        case "catalog-review":
          // The "not in catalog" review list (pharmacy).
          return touched.has("products") || touched.has("pharmacyProducts");
        case "turnover":
          // Turnover by month (sales less sale returns).
          return touched.has("sales") || touched.has("returns");
        case "registers":
          // The pharmacy registers (sales, prescriptions, stock movements, purchases).
          return (
            touched.has("sales") ||
            touched.has("rxRecords") ||
            touched.has("stockMovements") ||
            touched.has("purchases") ||
            touched.has("batches")
          );
        case "reorder":
          // Today's order (pharmacy): stock, batches, thresholds, medicine records, the short list
          // and who brings which company.
          return (
            touched.has("products") ||
            touched.has("batches") ||
            touched.has("pharmacyProducts") ||
            touched.has("stockMovements") ||
            touched.has("shortList") ||
            touched.has("suppliers")
          );
        case "company-returns":
          // The company-return builder and the money stuck in returns not settled yet (pharmacy).
          return (
            touched.has("returns") ||
            touched.has("batches") ||
            touched.has("products") ||
            touched.has("pharmacyProducts") ||
            touched.has("suppliers")
          );
        case "losses":
          // The expired / damaged register and the inspection list (pharmacy).
          return (
            touched.has("returns") ||
            touched.has("batches") ||
            touched.has("stockMovements")
          );
        case "supplier-dues":
          return (
            touched.has("suppliers") ||
            touched.has("purchases") ||
            touched.has("payments") ||
            touched.has("ledgerEntries") ||
            touched.has("returns")
          );
        case "movement-summary":
          return touched.has("stockMovements") || touched.has("products");
        case "stock-summary":
          return touched.has("products") || touched.has("stockMovements");
        case "dashboard":
        case "cash":
          return true;
        default:
          return false;
      }
    },
  });
}
