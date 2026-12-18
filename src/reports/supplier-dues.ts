import { type DueState, daysUntilDue, dueState } from "@/lib/purchase-math";

/**
 * What the shop owes each supplier, and by when (plan §7.1 `dueDate`, Phase 3): "due in 5 days",
 * "overdue". Pure, so the device (offline mode, src/reports/supplier-dues-local.ts) and the server
 * (online mode) give the same answer from the same records; a parity test holds them to it.
 *
 * Payments to a supplier are not tied to a purchase, so the balance is taken to cover the NEWEST
 * purchases that left something owed (the oldest are paid first, as shops do): walking a supplier's
 * purchases newest first, each takes what is left of the balance up to its own due. Those are the
 * purchases still open, and their due dates say when. Money in poisha, days are the shop's.
 */

/** What the report reads of a supplier. */
export interface DueSupplier {
  id: string;
  name: string;
  phone?: string | null;
  /** What we owe them (negative: they hold an advance of ours). */
  balance: number;
  deletedAt?: string | null;
}

/** What the report reads of a purchase. */
export interface DuePurchase {
  id: string;
  purchaseNo?: string | null;
  supplierId?: string | null;
  /** The purchase's day ("YYYY-MM-DD"). */
  date: string;
  /** When the supplier expects to be paid (absent: no credit days given). */
  dueDate?: string | null;
  /** What it left owed when it was entered. */
  due: number;
  status?: "active" | "voided" | null;
  createdAt: string;
}

/** A purchase still (partly) owed. */
export interface OpenPurchase {
  purchaseId: string;
  purchaseNo: string;
  date: string;
  dueDate: string | null;
  /** The part of the balance it stands for. */
  owed: number;
  /** Days until its due date (negative: overdue); null without one. */
  days: number | null;
  state: DueState;
}

export interface SupplierDueRow {
  supplierId: string;
  name: string;
  phone: string;
  balance: number;
  /** Oldest first. */
  open: OpenPurchase[];
  /** Of the balance, what is past its due date. */
  overdue: number;
  /** The earliest due date of the open purchases (null: none has one). */
  nextDueDate: string | null;
  /** Days until it (negative: overdue). */
  days: number | null;
  state: DueState;
}

export interface SupplierDuesReport {
  rows: SupplierDueRow[];
  /** All that is owed to suppliers. */
  total: number;
  /** Of it, past its due date. */
  overdue: number;
  /** Of it, due within `soonDays` (today included). */
  dueSoon: number;
}

/** "Due soon": within this many days (today included). */
export const DUE_SOON_DAYS = 7;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Newest first: by day, then when entered, then id (the same order everywhere). */
const newestFirst = (a: DuePurchase, b: DuePurchase) =>
  cmp(b.date, a.date) || cmp(b.createdAt, a.createdAt) || cmp(b.id, a.id);

const STATE_RANK: Record<DueState, number> = {
  overdue: 0,
  today: 1,
  upcoming: 2,
  none: 3,
};

/**
 * Every supplier we owe, with the purchases that are still open and when they fall due: overdue
 * first (the longest overdue first), then by the next due date, then by the balance.
 */
export function supplierDues(
  suppliers: readonly DueSupplier[],
  purchases: readonly DuePurchase[],
  today: string,
  soonDays = DUE_SOON_DAYS,
): SupplierDuesReport {
  const bySupplier = new Map<string, DuePurchase[]>();
  for (const p of purchases) {
    if (!p.supplierId || p.status === "voided" || !(p.due > 0)) continue;
    const list = bySupplier.get(p.supplierId) ?? [];
    list.push(p);
    bySupplier.set(p.supplierId, list);
  }

  const rows: SupplierDueRow[] = [];
  let total = 0;
  let overdue = 0;
  let dueSoon = 0;
  for (const s of suppliers) {
    if (s.deletedAt || !(s.balance > 0)) continue;
    let left = s.balance;
    const open: OpenPurchase[] = [];
    for (const p of [...(bySupplier.get(s.id) ?? [])].sort(newestFirst)) {
      if (left <= 0) break;
      const owed = Math.min(left, p.due);
      left -= owed;
      open.push({
        purchaseId: p.id,
        purchaseNo: p.purchaseNo ?? "",
        date: p.date,
        dueDate: p.dueDate ?? null,
        owed,
        days: daysUntilDue(p.dueDate, today),
        state: dueState({ dueDate: p.dueDate, due: owed }, today),
      });
    }
    open.reverse();
    const late = open
      .filter((o) => o.state === "overdue")
      .reduce((sum, o) => sum + o.owed, 0);
    const soon = open
      .filter(
        (o) =>
          o.days !== null &&
          o.days >= 0 &&
          o.days < soonDays &&
          o.state !== "none",
      )
      .reduce((sum, o) => sum + o.owed, 0);
    const dated = open
      .filter((o) => o.dueDate !== null)
      .sort((a, b) => cmp(a.dueDate as string, b.dueDate as string));
    const next = dated[0] ?? null;
    rows.push({
      supplierId: s.id,
      name: s.name,
      phone: s.phone ?? "",
      balance: s.balance,
      open,
      overdue: late,
      nextDueDate: next?.dueDate ?? null,
      days: next?.days ?? null,
      state: next?.state ?? "none",
    });
    total += s.balance;
    overdue += late;
    dueSoon += soon;
  }

  rows.sort(
    (a, b) =>
      STATE_RANK[a.state] - STATE_RANK[b.state] ||
      cmp(a.nextDueDate ?? "9999", b.nextDueDate ?? "9999") ||
      b.balance - a.balance ||
      cmp(a.supplierId, b.supplierId),
  );
  return { rows, total, overdue, dueSoon };
}

/**
 * Where one purchase stands in the report: still (partly) owed, with its days until due; null once
 * the supplier's balance no longer covers it (paid later, by `payment.pay`), whatever it left owed
 * when it was entered. The purchase screen's "due in 5 days / overdue" reads this.
 */
export function openPurchaseOf(
  report: SupplierDuesReport | undefined,
  supplierId: string,
  purchaseId: string,
): OpenPurchase | null {
  const open = report?.rows
    .find((r) => r.supplierId === supplierId)
    ?.open.find((o) => o.purchaseId === purchaseId);
  return open && open.owed > 0 ? open : null;
}
