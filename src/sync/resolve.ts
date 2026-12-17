import { applyServerDocs } from "@/db/local/apply-server";
import type { StoreDB } from "@/db/local/db";
import { setMeta } from "@/db/local/meta";
import { undoneByRemoving } from "./engine";
import { removeCreatedRecords, undoLocalEffects, undoneInFull } from "./undo";

/**
 * Settles an operation the server flagged as a conflict (both devices changed an important field).
 *   mine   → send it again, now based on the server's current version, so it wins
 *   server → drop it and show the server's version
 */
export async function resolveConflict(
  db: StoreDB,
  operationId: string,
  choice: "mine" | "server",
): Promise<void> {
  await db.transaction("rw", db.tables, async () => {
    const op = await db.outbox.where("operationId").equals(operationId).first();
    if (op?.status !== "conflict") return;
    const seq = op.seq as number;
    const server = op.serverDoc;

    if (choice === "mine") {
      const payload = {
        ...(op.payload as Record<string, unknown>),
        baseVersion: server?.version ?? 0,
      };
      await db.outbox.update(seq, {
        status: "pending",
        payload,
        attempts: 0,
        nextAttemptAt: 0,
        serverDoc: undefined,
        lastError: undefined,
      });
      if (server) await applyServerDocs(db, op.collection, [server]); // re-derive local state with this op replayed
    } else {
      await db.outbox.delete(seq);
      if (server) await applyServerDocs(db, op.collection, [server]);
      // What the op made alongside its own record goes too (a medicine.update that linked a product
      // made its pharmacy record here only): the server never had it.
      await removeCreatedRecords(
        db,
        op,
        new Set(server ? [`${op.collection}/${server.id}`] : []),
      );
      // Its edit of an existing pharmacy record stays on this device only: the server's version is
      // not in the conflict (that is the product's), so download again from the start.
      if (editsOtherRecords(op)) await setMeta(db, "cursor", 0);
    }
  });
}

/** The op also changed an existing record of another collection (a medicine's pharmacy record). */
function editsOtherRecords(op: { type: string; payload: unknown }): boolean {
  const p = op.payload as { pharmacy?: unknown; phBaseVersion?: number };
  return (
    op.type === "medicine.update" && !!p.pharmacy && (p.phBaseVersion ?? 0) > 0
  );
}

/** Puts a failed operation back in the queue (e.g. after the cause was fixed). */
export async function retryOperation(
  db: StoreDB,
  operationId: string,
): Promise<void> {
  await db.outbox
    .where("operationId")
    .equals(operationId)
    .filter((op) => op.status === "failed")
    .modify({
      status: "pending",
      attempts: 0,
      nextAttemptAt: 0,
      lastError: undefined,
    });
}

/**
 * Abandons a failed operation and undoes what it showed on screen.
 * If the server gave us its version we restore that; otherwise a created record is removed, and for
 * edits we re-download from the start so the screen converges on the server's truth.
 */
export async function discardOperation(
  db: StoreDB,
  operationId: string,
): Promise<void> {
  await db.transaction("rw", db.tables, async () => {
    const op = await db.outbox.where("operationId").equals(operationId).first();
    if (op?.status !== "failed") return;
    await db.outbox.delete(op.seq as number);
    await undoLocalEffects(db, op);

    if (op.serverDoc) await applyServerDocs(db, op.collection, [op.serverDoc]);
    else if (undoneByRemoving(op))
      await db.table(op.collection).delete(op.entityId);
    else if (!undoneInFull(op)) await setMeta(db, "cursor", 0);
    await removeCreatedRecords(
      db,
      op,
      new Set(op.serverDoc ? [`${op.collection}/${op.serverDoc.id}`] : []),
    );
  });
}
