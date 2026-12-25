import { isSettlementDoc } from "@/lib/company-returns";
import type { StoreDB } from "../db";
import type { ReturnSettlementDoc } from "../types";

/**
 * A company return's settlements on this device (plan §9.3), cancelled ones too, oldest first. They
 * live in `returns` beside the returns and share the `refId` index with them.
 */
export async function settlementsOf(
  db: StoreDB,
  returnId: string,
): Promise<ReturnSettlementDoc[]> {
  const rows: unknown[] = await db.returns
    .where("refId")
    .equals(returnId)
    .toArray();
  return rows
    .filter(isSettlementDoc)
    .sort(
      (a, b) =>
        (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) ||
        (a.id < b.id ? -1 : 1),
    );
}
