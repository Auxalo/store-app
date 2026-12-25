import { comparePerBase } from "@/lib/batches";
import type { BatchClearance } from "@/lib/clearance";
import { mrpOf } from "@/lib/packs";
import type { Batch } from "./types";

/** What `batch.update` may change on a batch (never its batch no. or expiry). */
export interface BatchChanges {
  mrp?: number;
  mrpPer?: number;
  status?: "active" | "quarantined" | "recalled";
  note?: string;
  mfgDate?: string | null;
  /** A manager's clearance discount on near-expiry stock (Phase 4); null clears it. */
  clearance?: BatchClearance | null;
}

/** MRP per base unit, to compare two MRPs printed for different pack sizes. */
export const mrpPerBase = (anchor: { mrp: number; mrpPer: number }) =>
  anchor.mrp / anchor.mrpPer;

/** Whether the changes raise the batch's printed price (the owner's to do). */
export function raisesMrp(
  batch: Pick<Batch, "mrp" | "mrpPer">,
  changes: BatchChanges,
): boolean {
  if (changes.mrp === undefined && changes.mrpPer === undefined) return false;
  const was = mrpOf(batch);
  if (!was) return false;
  const next = {
    mrp: changes.mrp ?? was.mrp,
    mrpPer: changes.mrpPer ?? was.mrpPer,
  };
  return comparePerBase(next, was) > 0;
}

/**
 * The fields a `batch.update` writes on a batch: what it changes, and for a new MRP the one it
 * replaces (so a sale priced at the old one is still honoured) and the highest it has ever been.
 * The device handler and the overlay both use this.
 */
export function batchUpdateFields(
  batch: Pick<Batch, "mrp" | "mrpPer" | "mrpMax" | "status">,
  changes: BatchChanges,
  at: string,
): Partial<Batch> {
  const next: Partial<Batch> = {};
  if (changes.status !== undefined) {
    next.status = changes.status;
    // The day it was set aside, for the inspection list (the server keeps it the same way).
    if (changes.status === "active") next.quarantinedAt = null;
    else if (batch.status === "active") next.quarantinedAt = at;
  }
  if (changes.note !== undefined) next.note = changes.note;
  if (changes.mfgDate !== undefined) next.mfgDate = changes.mfgDate;
  if (changes.clearance !== undefined)
    next.clearance = changes.clearance
      ? { bp: changes.clearance.bp, until: changes.clearance.until }
      : null;
  if (changes.mrp !== undefined || changes.mrpPer !== undefined) {
    const was = mrpOf(batch);
    const mrp = changes.mrp ?? batch.mrp ?? 0;
    const mrpPer = changes.mrpPer ?? batch.mrpPer ?? 1;
    Object.assign(next, {
      mrp,
      mrpPer,
      mrpMax: Math.max(batch.mrpMax ?? batch.mrp ?? 0, mrp),
      ...(was
        ? {
            previousMrp: was.mrp,
            previousMrpPer: was.mrpPer,
            mrpChangedAt: at,
          }
        : {}),
    });
  }
  return next;
}
