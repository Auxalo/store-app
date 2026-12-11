import type { OutboxOp } from "./types";

/**
 * Commands whose own records (movements, ledger entries) are the reversal of something: a
 * cancellation names them `<id>:v…`, everything else `<id>:…` without the `v`.
 */
const VOIDS: ReadonlySet<string> = new Set([
  "sale.void",
  "payment.void",
  "return.void",
  "purchase.void",
]);

/**
 * Whether a record (a stock movement, a ledger entry) was written by this operation. A command
 * names the records it writes after its own id, the operation's `entityId` ("<id>:m0", "<id>:l",
 * "<id>:out"; a cancellation "<id>:vm0"), so undo and the overlays can find them again.
 */
export function opOwns(
  op: Pick<OutboxOp, "type" | "entityId">,
  recordId: string,
): boolean {
  const root = op.entityId;
  if (!recordId.startsWith(`${root}:`)) return false;
  const isVoidRecord = recordId.startsWith(`${root}:v`);
  return VOIDS.has(op.type) ? isVoidRecord : !isVoidRecord;
}

export const isVoidOp = (type: string) => VOIDS.has(type);
