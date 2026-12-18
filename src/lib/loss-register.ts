import { WRITE_OFF_REASONS } from "@/schemas/batch";
import { isExpired } from "./expiry";
import { lineTotal } from "./qty";
import { returnLineBase } from "./refund";
import { COUNT_REASON } from "./stock-count";

/**
 * The expired / damaged register (plan §10, Phase 4; §12 row 104) and the printable inspection list
 * "মেয়াদ শেষ — কোম্পানি ফেরতের জন্য আলাদা রাখা" (expired — set aside for company return). Pure row
 * builders over plain records, so the device (Dexie) and the server (MongoDB) give the same rows.
 * Quantities are milli BASE units, money poisha.
 */

export type LossKind = "writeOff" | "discard" | "companyReturn";

export interface LossRow {
  serial: number;
  /** Movement id, or `${returnId}:${lineIndex}`. */
  id: string;
  date: string;
  kind: LossKind;
  productId: string;
  productName: string;
  batchId: string | null;
  batchNo: string;
  expiry: string;
  qtyBase: number;
  /**
   * A write-off: the cost it took out of the batch. A discard: what was refunded for it. A company
   * return: its value (what the company owes for it).
   */
  value: number;
  /** The reason code ("expired", "damaged", "blister_opened", "near_expiry", ...). */
  reason: string;
  /** The return (or for a write-off, the adjustment) it belongs to, and its number. */
  refId: string;
  refNo: string;
  by: string;
}

/** A stock movement as the register reads it. */
export interface LossMovement {
  id: string;
  productId: string;
  type: string;
  qtyDelta: number;
  batchId?: string | null;
  costDelta?: number | null;
  reason?: string | null;
  refType?: string | null;
  refId?: string | null;
  createdAt: string;
  createdBy: string;
}

/** A return as the register reads it (sale or purchase). */
export interface LossReturn {
  id: string;
  kind: string;
  returnNo: string;
  status?: string | null;
  restock?: boolean;
  settlement?: string | null;
  createdAt: string;
  createdBy: string;
  lines: ReadonlyArray<{
    productId: string;
    productName: string;
    qty: number;
    factor?: number | null;
    qtyBase?: number | null;
    unitAmount: number;
    amount?: number | null;
    batchId?: string | null;
    batches?: ReadonlyArray<{ batchId: string | null; qty: number }> | null;
    restock?: boolean;
    discardReason?: string | null;
    reason?: string | null;
  }>;
}

const WRITE_OFF = new Set<string>(WRITE_OFF_REASONS);

/** Whether a movement is a write-off: stock out as damage, or with a write-off reason (not a count). */
export function isWriteOff(m: LossMovement): boolean {
  if (m.qtyDelta >= 0) return false;
  if (m.refType === COUNT_REASON || m.reason === COUNT_REASON) return false;
  return m.type === "damage" || WRITE_OFF.has(m.reason ?? "");
}

/**
 * The register: write-offs (damage / write-off reasons), discards (sale-return lines not put back,
 * with their `discardReason`) and company returns (purchase-return lines with a reason, or any line
 * of a return made with settlement "later"), in time order then id, numbered. Cancelled returns are
 * left out.
 */
export function lossRegister(input: {
  movements: readonly LossMovement[];
  returns: readonly LossReturn[];
  batches?: ReadonlyMap<string, { batchNo: string; expiry: string }>;
  productNames?: ReadonlyMap<string, string>;
}): LossRow[] {
  const batchOf = (id: string | null | undefined) =>
    id ? input.batches?.get(id) : undefined;
  const rows: Omit<LossRow, "serial">[] = [];

  for (const m of input.movements) {
    if (!isWriteOff(m)) continue;
    const b = batchOf(m.batchId);
    rows.push({
      id: m.id,
      date: m.createdAt,
      kind: "writeOff",
      productId: m.productId,
      productName: input.productNames?.get(m.productId) ?? "",
      batchId: m.batchId ?? null,
      batchNo: b?.batchNo ?? "",
      expiry: b?.expiry ?? "",
      qtyBase: -m.qtyDelta,
      value: Math.max(0, -(m.costDelta ?? 0)),
      reason: m.reason || (m.type === "damage" ? "damaged" : ""),
      refId: m.refId ?? "",
      refNo: "",
      by: m.createdBy,
    });
  }

  for (const r of input.returns) {
    if (r.status === "voided") continue;
    if (r.kind !== "sale" && r.kind !== "purchase") continue;
    r.lines.forEach((l, i) => {
      const value = l.amount ?? lineTotal(l.unitAmount, l.qty);
      const base = returnLineBase({ ...l, itemIndex: i });
      if (r.kind === "sale") {
        if ((l.restock ?? r.restock) !== false) return;
        const batchId = l.batches?.find((p) => p.batchId)?.batchId ?? null;
        const b = batchOf(batchId);
        rows.push({
          id: `${r.id}:${i}`,
          date: r.createdAt,
          kind: "discard",
          productId: l.productId,
          productName: l.productName,
          batchId,
          batchNo: b?.batchNo ?? "",
          expiry: b?.expiry ?? "",
          qtyBase: base,
          value,
          reason: l.discardReason ?? "",
          refId: r.id,
          refNo: r.returnNo,
          by: r.createdBy,
        });
        return;
      }
      if (!l.reason && r.settlement !== "later") return;
      const b = batchOf(l.batchId);
      rows.push({
        id: `${r.id}:${i}`,
        date: r.createdAt,
        kind: "companyReturn",
        productId: l.productId,
        productName: l.productName,
        batchId: l.batchId ?? null,
        batchNo: b?.batchNo ?? "",
        expiry: b?.expiry ?? "",
        qtyBase: base,
        value,
        reason: l.reason ?? "",
        refId: r.id,
        refNo: r.returnNo,
        by: r.createdBy,
      });
    });
  }

  return rows
    .sort((a, b) =>
      a.date < b.date
        ? -1
        : a.date > b.date
          ? 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
    )
    .map((row, i) => ({ serial: i + 1, ...row }));
}

/** What the inspection list reads of a batch. */
export interface InspectionBatch {
  id: string;
  productId: string;
  batchNo: string;
  expiry: string;
  qty: number;
  status: string;
  quarantineOf?: string | null;
  createdAt?: string | null;
  /** When it was set aside, when known (the quarantine transfer or status change). */
  quarantinedAt?: string | null;
}

export interface InspectionRow {
  batchId: string;
  productId: string;
  productName: string;
  batchNo: string;
  expiry: string;
  qtyBase: number;
  status: string;
  expired: boolean;
  /** The day it was set aside; null when it is expired stock not yet set aside. */
  quarantinedAt: string | null;
}

/**
 * The printable "set aside for company return" list for an inspection: every batch holding stock
 * that has expired or is set aside (quarantined / recalled, or a quarantine twin), with the date it
 * was set aside (a twin's: when it was made). By expiry, then product name.
 */
export function inspectionList(input: {
  batches: readonly InspectionBatch[];
  productNames?: ReadonlyMap<string, string>;
  today: string;
}): InspectionRow[] {
  const out: InspectionRow[] = [];
  for (const b of input.batches) {
    if (b.status === "merged" || !(b.qty > 0)) continue;
    const expired = isExpired(b.expiry, input.today);
    const setAside =
      b.status === "quarantined" || b.status === "recalled" || !!b.quarantineOf;
    if (!expired && !setAside) continue;
    out.push({
      batchId: b.id,
      productId: b.productId,
      productName: input.productNames?.get(b.productId) ?? "",
      batchNo: b.batchNo,
      expiry: b.expiry,
      qtyBase: b.qty,
      status: b.status,
      expired,
      quarantinedAt:
        b.quarantinedAt ??
        (setAside && b.quarantineOf ? (b.createdAt ?? null) : null),
    });
  }
  return out.sort(
    (a, b) =>
      (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0) ||
      a.productName.localeCompare(b.productName, "en") ||
      (a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0),
  );
}
