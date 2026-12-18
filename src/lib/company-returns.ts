import type { ReturnSettlementDoc } from "@/db/local/types";
import { batchCostFor } from "./batches";
import { daysLeft, isExpired, NEAR_EXPIRY_DAYS, todayYmd } from "./expiry";
import type { PackLevel } from "./packs";
import { purchaseLineBase, shareBy } from "./purchase-math";
import { lineTotal } from "./qty";

/**
 * Company (expiry) returns, "কোম্পানি ফেরত" (plan §9.3, Phase 4), as pure code: which batches to
 * send back and to whom, how a return made with settlement "later" is settled over time
 * (credit, cash, replacement goods, write-off), and the "আটকে থাকা টাকা" (money stuck) report.
 * The device, the server and the reports all use these, so they agree. Quantities are milli BASE
 * units, money poisha.
 */

/** Why a line goes back to the company. */
export const COMPANY_RETURN_REASONS = [
  "expired",
  "near_expiry",
  "damaged",
  "recall",
  "wrong_item",
] as const;
export type CompanyReturnReason = (typeof COMPANY_RETURN_REASONS)[number];

/** Batches this close to expiry (or past it) may go back to the company. Fixed in code (§8.4). */
export const COMPANY_RETURN_WINDOW_DAYS = NEAR_EXPIRY_DAYS;

// ---------------------------------------------------------------------------------------------
// Settlement record ids (plan §9.3, §13.5). A settlement's own id is the `returns` record
// (`kind: "settlement"`); everything it writes is named after it.

export const settlementIds = {
  /** The supplier ledger entry for `credited`. */
  ledger: (settleId: string) => `${settleId}:l`,
  /** The replacement purchase (free goods at the claim value). */
  purchase: (settleId: string) => `${settleId}:pu`,
  /** The replacement purchase's movement for line `i`. */
  movement: (settleId: string, i: number) => `${settleId}:pu:m${i}`,
  /** The ledger entry `purchaseReturn.settleVoid` writes to reverse `${settleId}:l`. */
  voidLedger: (settleId: string) => `${settleId}:vl`,
} as const;

/**
 * A `returns` record that is a settlement, not a return (`kind: "settlement"`): lists, reports and
 * stock code that mean returns skip it.
 */
export function isSettlementDoc(doc: unknown): doc is ReturnSettlementDoc {
  return (
    typeof doc === "object" &&
    doc !== null &&
    ((doc as { kind?: unknown }).kind === "settlement" ||
      (doc as { type?: unknown }).type === "settlement")
  );
}

// ---------------------------------------------------------------------------------------------
// Quantities

/** Base units in one strip of the product (its "strip" level); 1 when it has none (a bottle). */
export function stripBaseOf(product: {
  packs?: readonly PackLevel[] | null;
}): number {
  return product.packs?.find((l) => l.unit === "strip")?.base ?? 1;
}

/**
 * The quantity suggested to send back: whole strips only (companies take only whole strips, §12
 * row 58), `floor(max(0, qty) / strip)`; a batch at or below zero suggests nothing (row 59).
 */
export function suggestedReturnQty(
  batchQty: number,
  stripBase: number,
): { strips: number; qtyBase: number } {
  const perStrip = Math.max(1, Math.floor(stripBase)) * 1000;
  const strips = Math.floor(Math.max(0, batchQty) / perStrip);
  return { strips, qtyBase: strips * perStrip };
}

/** More than the batch holds (by the records) goes back only with a manager's confirm (row 59). */
export const returnNeedsManager = (qtyBase: number, batchQty: number) =>
  qtyBase > Math.max(0, batchQty);

/**
 * What `qtyBase` of a batch is worth going back without a purchase to price it from: at the
 * batch's average cost (all of its cost when all of its costed stock goes), or the product's
 * purchase price for a batch with no costed stock. Same rule as a write-off (§6.1).
 */
export function batchReturnValue(
  batch: { costTotal: number; costQty: number },
  purchasePrice: number,
  qtyBase: number,
): number {
  return Math.max(0, batchCostFor(batch, purchasePrice, qtyBase));
}

// ---------------------------------------------------------------------------------------------
// The builder: claimable batches grouped by manufacturer, mapped to a supplier

export interface ReturnBatchFacts {
  id: string;
  productId: string;
  batchNo: string;
  expiry: string;
  qty: number;
  costTotal: number;
  costQty: number;
  status: string;
  supplierId?: string | null;
  quarantineOf?: string | null;
}

export interface ReturnProductFacts {
  id: string;
  name: string;
  unit: string;
  packs?: readonly PackLevel[] | null;
  /** Poisha per base unit (for a batch without costed stock). */
  purchasePrice: number;
  /** The manufacturer (catalog company id, from the product's pharmacy record). */
  companyId?: string | null;
  companyName?: string | null;
  /** Deleted products are left out. */
  deleted?: boolean;
}

export interface ReturnSupplierFacts {
  id: string;
  name: string;
  /** Catalog company ids the supplier brings (supplier.companyIds). */
  companyIds?: readonly string[] | null;
}

export interface CompanyReturnCandidate {
  batchId: string;
  productId: string;
  productName: string;
  unit: string;
  batchNo: string;
  expiry: string;
  state: "expired" | "near_expiry";
  /** Calendar days to the expiry (negative once expired). */
  daysLeft: number;
  /** What the batch holds by the records (milli base units; may be ≤ 0). */
  batchQty: number;
  stripBase: number;
  suggestedStrips: number;
  suggestedQtyBase: number;
  /** The suggested quantity at batch cost. */
  value: number;
  reason: CompanyReturnReason;
  /** Set aside already (a quarantine twin, or the batch itself quarantined / recalled). */
  setAside: boolean;
}

/**
 * How the group found its supplier: a supplier that brings the company (`supplier.companyIds`), the
 * batch's own supplier (the company is not mapped), or none ("কোম্পানি ঠিক করুন").
 */
export type SupplierVia = "company" | "batch" | "none";

export interface CompanyReturnGroup {
  /** `${companyId ?? ""}|${supplierId ?? ""}`. */
  key: string;
  companyId: string | null;
  companyName: string;
  supplierId: string | null;
  supplierName: string;
  via: SupplierVia;
  lines: CompanyReturnCandidate[];
  /** Σ line values. */
  value: number;
}

/**
 * The company-return builder: every batch that has expired or expires within 90 days (not merged,
 * not empty), grouped by its product's manufacturer and the supplier who takes it back. A company
 * goes to the supplier mapped to it (the batch's own supplier when several are, else the first by
 * name); a company no supplier is mapped to falls back to the batch's supplier; with neither, the
 * group has no supplier (`via: "none"`). Suggested quantities are whole strips. Groups with a
 * supplier first (by company name, then supplier), lines by expiry then name.
 */
export function companyReturnCandidates(input: {
  batches: readonly ReturnBatchFacts[];
  products: readonly ReturnProductFacts[];
  suppliers: readonly ReturnSupplierFacts[];
  /** "YYYY-MM-DD" in the store's time zone. */
  today: string;
  windowDays?: number;
}): CompanyReturnGroup[] {
  const window = input.windowDays ?? COMPANY_RETURN_WINDOW_DAYS;
  const products = new Map(input.products.map((p) => [p.id, p]));
  const suppliers = [...input.suppliers].sort(
    (a, b) => a.name.localeCompare(b.name, "en") || cmp(a.id, b.id),
  );
  const supplierById = new Map(suppliers.map((s) => [s.id, s]));
  const groups = new Map<string, CompanyReturnGroup>();

  for (const b of input.batches) {
    if (b.status === "merged" || b.qty === 0) continue;
    const product = products.get(b.productId);
    if (!product || product.deleted) continue;
    const left = daysLeft(b.expiry, input.today);
    const expired = isExpired(b.expiry, input.today);
    if (!expired && !(left <= window)) continue;

    const companyId = product.companyId || null;
    const mapped = companyId
      ? suppliers.filter((s) => s.companyIds?.includes(companyId))
      : [];
    let supplier: ReturnSupplierFacts | null = null;
    let via: SupplierVia = "none";
    if (mapped.length > 0) {
      supplier = mapped.find((s) => s.id === b.supplierId) ?? mapped[0];
      via = "company";
    } else if (b.supplierId) {
      supplier = supplierById.get(b.supplierId) ?? null;
      if (supplier) via = "batch";
    }

    const stripBase = stripBaseOf(product);
    const suggested = suggestedReturnQty(b.qty, stripBase);
    const line: CompanyReturnCandidate = {
      batchId: b.id,
      productId: b.productId,
      productName: product.name,
      unit: product.unit,
      batchNo: b.batchNo,
      expiry: b.expiry,
      state: expired ? "expired" : "near_expiry",
      daysLeft: left,
      batchQty: b.qty,
      stripBase,
      suggestedStrips: suggested.strips,
      suggestedQtyBase: suggested.qtyBase,
      value:
        suggested.qtyBase > 0
          ? batchReturnValue(b, product.purchasePrice, suggested.qtyBase)
          : 0,
      reason: expired ? "expired" : "near_expiry",
      setAside:
        !!b.quarantineOf ||
        b.status === "quarantined" ||
        b.status === "recalled",
    };

    const key = `${companyId ?? ""}|${supplier?.id ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        companyId,
        companyName: (product.companyName ?? "").trim(),
        supplierId: supplier?.id ?? null,
        supplierName: supplier?.name ?? "",
        via,
        lines: [],
        value: 0,
      };
      groups.set(key, group);
    }
    group.lines.push(line);
    group.value += line.value;
  }

  const out = [...groups.values()];
  for (const g of out)
    g.lines.sort(
      (a, b) =>
        cmp(a.expiry, b.expiry) ||
        a.productName.localeCompare(b.productName, "en") ||
        cmp(a.batchId, b.batchId),
    );
  return out.sort(
    (a, b) =>
      Number(a.via === "none") - Number(b.via === "none") ||
      Number(!a.companyName) - Number(!b.companyName) ||
      a.companyName.localeCompare(b.companyName, "en") ||
      a.supplierName.localeCompare(b.supplierName, "en") ||
      cmp(a.key, b.key),
  );
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// Settlement (`purchaseReturn.settle`): status is derived, nothing on the return is changed

/** What one settlement put against a return (poisha). */
export interface SettlementAmounts {
  credited?: number | null;
  cashBack?: number | null;
  writeOff?: number | null;
  /** The value of the replacement goods (the claim spread over them). */
  replacementValue?: number | null;
  status?: string | null;
}

const amt = (n: number | null | undefined) =>
  typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;

/** All a settlement counts for: credited + cash + replacement + write-off. */
export const settlementTotal = (s: SettlementAmounts) =>
  amt(s.credited) + amt(s.cashBack) + amt(s.replacementValue) + amt(s.writeOff);

export type CompanyReturnStatus = "open" | "settled" | "voided";

export interface CompanyReturnState {
  /** The return's value (its total). */
  value: number;
  /** Σ active settlements. */
  settled: number;
  /** What came back as money or goods: credited + cash + replacement. */
  recovered: number;
  writtenOff: number;
  /** Still open: max(0, value − settled). */
  remaining: number;
  /** The part of the value closed by a write-off rather than recovered (row 55, 56). */
  loss: number;
  /** Recovered beyond the value (a company that credited more). */
  gain: number;
  status: CompanyReturnStatus;
  /** Active settlements count (a return that has any cannot be voided: HAS_SETTLEMENTS). */
  activeSettlements: number;
}

/**
 * Where a return made with settlement "later" stands: open until Σ (credited + cash + replacement +
 * write-off) of its active settlements reaches its value. A cancelled settlement counts for nothing.
 */
export function companyReturnState(
  ret: { total: number; status?: string | null },
  settlements: readonly SettlementAmounts[],
): CompanyReturnState {
  const value = amt(ret.total);
  let recovered = 0;
  let writtenOff = 0;
  let activeSettlements = 0;
  for (const s of settlements) {
    if (s.status === "voided") continue;
    activeSettlements += 1;
    recovered += amt(s.credited) + amt(s.cashBack) + amt(s.replacementValue);
    writtenOff += amt(s.writeOff);
  }
  const settled = recovered + writtenOff;
  const remaining = Math.max(0, value - settled);
  return {
    value,
    settled,
    recovered,
    writtenOff,
    remaining,
    loss: Math.max(0, Math.min(value, settled) - recovered),
    gain: Math.max(0, recovered - value),
    status:
      ret.status === "voided"
        ? "voided"
        : settled >= value
          ? "settled"
          : "open",
    activeSettlements,
  };
}

/**
 * What is wrong with a settlement before it is saved, or null: it must put something against the
 * return ("empty"), and money credited needs a supplier to credit ("supplierForDue").
 */
export function settlementProblem(
  s: SettlementAmounts,
  hasSupplier: boolean,
): "empty" | "supplierForDue" | null {
  if (settlementTotal(s) <= 0) return "empty";
  if (amt(s.credited) > 0 && !hasSupplier) return "supplierForDue";
  return null;
}

/** One replacement line as the spread reads it (quantities milli line units, TP per 1 unit). */
export interface ReplacementLineFacts {
  freeQty: number;
  factor?: number | null;
  /** The trade price per 1 of the line's unit (poisha): the weight of the spread. */
  tp: number;
}

/**
 * The claim value spread over the replacement lines by TP (TP × qty), so each batch comes in at
 * its share and nothing is owed to the supplier (rows 54). Lines without a TP (all of them 0) share
 * by base quantity instead. Shares add up to `claimValue` exactly.
 */
export function replacementLanded(
  lines: readonly ReplacementLineFacts[],
  claimValue: number,
): number[] {
  const value = amt(claimValue);
  const byTp = lines.map((l) => lineTotal(Math.max(0, l.tp), l.freeQty));
  if (byTp.some((w) => w > 0)) return shareBy(byTp, value);
  return shareBy(
    lines.map((l) =>
      purchaseLineBase({ qty: 0, freeQty: l.freeQty, factor: l.factor }),
    ),
    value,
  );
}

// ---------------------------------------------------------------------------------------------
// "আটকে থাকা টাকা" (money stuck in company returns): by company and by age

/** Age buckets, in days since the return was made: 0–30, 31–60, 61–90, 91–180, over 180. */
export const MONEY_STUCK_AGE_BUCKETS = [30, 60, 90, 180] as const;
export type MoneyStuckAge = "0-30" | "31-60" | "61-90" | "91-180" | "180+";
const AGE_LABELS: readonly MoneyStuckAge[] = [
  "0-30",
  "31-60",
  "61-90",
  "91-180",
  "180+",
];

export function moneyStuckAge(days: number): MoneyStuckAge {
  const i = MONEY_STUCK_AGE_BUCKETS.findIndex((limit) => days <= limit);
  return AGE_LABELS[i === -1 ? AGE_LABELS.length - 1 : i];
}

/** A purchase return as the report reads it. */
export interface StuckReturnFacts {
  id: string;
  returnNo?: string;
  createdAt: string;
  settlement?: string | null;
  status?: string | null;
  total: number;
  companyId?: string | null;
  companyName?: string | null;
  partyId?: string | null;
  partyName?: string | null;
}

/** A settlement as the report reads it (`refId` / `returnId`: the return it settles). */
export interface StuckSettlementFacts extends SettlementAmounts {
  returnId: string;
}

export interface MoneyStuckRow {
  id: string;
  returnNo: string;
  companyId: string | null;
  companyName: string;
  supplierId: string | null;
  supplierName: string;
  /** The day it was made (store time zone). */
  day: string;
  ageDays: number;
  age: MoneyStuckAge;
  value: number;
  remaining: number;
}

export interface MoneyStuck {
  total: number;
  rows: MoneyStuckRow[];
  byCompany: Array<{
    companyId: string | null;
    companyName: string;
    amount: number;
    count: number;
    oldestDays: number;
  }>;
  byAge: Array<{ age: MoneyStuckAge; amount: number; count: number }>;
}

/**
 * Money stuck in company returns: every active return made with settlement "later" that is still
 * open, with what remains of it, by company (largest first) and by age (every bucket, in order).
 * Days are counted in the store's time zone, the same on the device and the server.
 */
export function moneyStuck(input: {
  returns: readonly StuckReturnFacts[];
  settlements: readonly StuckSettlementFacts[];
  today: string;
  timeZone: string;
}): MoneyStuck {
  const byReturn = new Map<string, StuckSettlementFacts[]>();
  for (const s of input.settlements) {
    const list = byReturn.get(s.returnId) ?? [];
    list.push(s);
    byReturn.set(s.returnId, list);
  }
  const rows: MoneyStuckRow[] = [];
  for (const r of input.returns) {
    if (r.settlement !== "later" || r.status === "voided") continue;
    const state = companyReturnState(r, byReturn.get(r.id) ?? []);
    if (state.remaining <= 0) continue;
    const day = todayYmd(input.timeZone, Date.parse(r.createdAt));
    const ageDays = Math.max(0, -daysLeft(day, input.today));
    rows.push({
      id: r.id,
      returnNo: r.returnNo ?? "",
      companyId: r.companyId || null,
      companyName: (r.companyName ?? "").trim(),
      supplierId: r.partyId ?? null,
      supplierName: r.partyName ?? "",
      day,
      ageDays,
      age: moneyStuckAge(ageDays),
      value: state.value,
      remaining: state.remaining,
    });
  }
  rows.sort((a, b) => b.ageDays - a.ageDays || cmp(a.id, b.id));

  const companies = new Map<string, MoneyStuck["byCompany"][number]>();
  const ages = new Map<MoneyStuckAge, { amount: number; count: number }>(
    AGE_LABELS.map((a) => [a, { amount: 0, count: 0 }]),
  );
  let total = 0;
  for (const row of rows) {
    total += row.remaining;
    const key = row.companyId ? `c:${row.companyId}` : `n:${row.companyName}`;
    const c = companies.get(key) ?? {
      companyId: row.companyId,
      companyName: row.companyName,
      amount: 0,
      count: 0,
      oldestDays: 0,
    };
    c.amount += row.remaining;
    c.count += 1;
    c.oldestDays = Math.max(c.oldestDays, row.ageDays);
    companies.set(key, c);
    const a = ages.get(row.age);
    if (a) {
      a.amount += row.remaining;
      a.count += 1;
    }
  }
  return {
    total,
    rows,
    byCompany: [...companies.values()].sort(
      (a, b) =>
        b.amount - a.amount ||
        a.companyName.localeCompare(b.companyName, "en") ||
        cmp(a.companyId ?? "", b.companyId ?? ""),
    ),
    byAge: AGE_LABELS.map((age) => ({
      age,
      ...(ages.get(age) ?? { amount: 0, count: 0 }),
    })),
  };
}
