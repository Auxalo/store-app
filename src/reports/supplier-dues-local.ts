import type { StoreDB } from "@/db/local/db";
import { shopToday } from "@/db/local/queries/batches";
import { type SupplierDuesReport, supplierDues } from "./supplier-dues";

/**
 * What the shop owes its suppliers and by when, read from this device (offline mode): the same
 * rules as the server (src/reports/supplier-dues.ts). Only the suppliers owed anything, and their
 * purchases (by the supplier index).
 */
export async function loadSupplierDues(
  db: StoreDB,
  today?: string,
): Promise<SupplierDuesReport> {
  const suppliers = await db.suppliers
    .filter((s) => !s.deletedAt && s.balance > 0)
    .toArray();
  const purchases =
    suppliers.length > 0
      ? await db.purchases
          .where("supplierId")
          .anyOf(suppliers.map((s) => s.id))
          .filter((p) => p.due > 0 && p.status !== "voided")
          .toArray()
      : [];
  return supplierDues(suppliers, purchases, today ?? (await shopToday(db)));
}
