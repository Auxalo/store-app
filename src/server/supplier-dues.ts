import type { Db } from "mongodb";
import { todayYmd } from "@/lib/expiry";
import {
  type DuePurchase,
  type DueSupplier,
  type SupplierDuesReport,
  supplierDues,
} from "@/reports/supplier-dues";
import { storeTimeZone, type Viewer } from "./data/service";

/**
 * What the shop owes its suppliers and by when (plan §7.1 `dueDate`, Phase 3) in online mode: the
 * suppliers owed anything and their purchases still owed, from MongoDB, through the same rules as
 * the device (src/reports/supplier-dues.ts). Two reads, both naming the shop; nothing more for a
 * shop that owes no one.
 */
export async function serverSupplierDues(
  db: Db,
  viewer: Viewer,
  nowMs = Date.now(),
): Promise<SupplierDuesReport> {
  const { storeId } = viewer;
  const timeZone = viewer.timeZone ?? (await storeTimeZone(db, storeId));
  const today = todayYmd(timeZone, nowMs);
  const suppliers = await db
    .collection<{
      _id: string;
      name?: string;
      phone?: string;
      balance?: number;
    }>("suppliers")
    .find(
      { storeId, deletedAt: null, balance: { $gt: 0 } },
      { projection: { name: 1, phone: 1, balance: 1 } },
    )
    .toArray();
  const purchases =
    suppliers.length > 0
      ? await db
          .collection<{ _id: string } & Omit<DuePurchase, "id">>("purchases")
          .find(
            {
              storeId,
              supplierId: { $in: suppliers.map((s) => s._id) },
              due: { $gt: 0 },
              status: { $ne: "voided" },
            },
            {
              projection: {
                purchaseNo: 1,
                supplierId: 1,
                date: 1,
                dueDate: 1,
                due: 1,
                status: 1,
                createdAt: 1,
              },
            },
          )
          .toArray()
      : [];
  return supplierDues(
    suppliers.map(
      (s): DueSupplier => ({
        id: s._id,
        name: s.name ?? "",
        phone: s.phone ?? "",
        balance: Number(s.balance ?? 0),
      }),
    ),
    purchases.map(
      ({ _id, ...p }): DuePurchase => ({ ...p, id: _id }) as DuePurchase,
    ),
    today,
  );
}
