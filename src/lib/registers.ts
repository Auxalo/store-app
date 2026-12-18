import { WRITE_OFF_REASONS } from "@/schemas/batch";
import { marginBp } from "./discount-cap";
import { divRound } from "./money";
import { stockQty } from "./packs";
import { lineTotal } from "./qty";
import { returnLineBase } from "./refund";
import { type RxKind, rxSerialOrder } from "./rx";

/**
 * The pharmacy registers and the profit-by-company report (plan §10, Phase 2) as pure row builders
 * over plain records. The device feeds them from Dexie and the server from MongoDB, so the two give
 * the same rows (parity tests). Serials are worked out here, at print / export time, never stored.
 * Quantities are milli BASE units unless named otherwise; money poisha.
 */

const byTimeThenId = (
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
) => rxSerialOrder(a, b);

const isVoided = (doc: { status?: string | null }) => doc.status === "voided";

/** What a register knows of a batch it names. */
export interface RegisterBatchInfo {
  batchNo: string;
  expiry: string;
}

/** The batch nos. of a line's allocations ("BX1, BX2"; the pool and unknown batches: none). */
function batchNosOf(
  parts:
    | ReadonlyArray<{ batchId: string | null; batchNo?: string }>
    | null
    | undefined,
  batches: ReadonlyMap<string, RegisterBatchInfo> | undefined,
): string[] {
  const out: string[] = [];
  for (const p of parts ?? []) {
    const no =
      (p.batchId ? batches?.get(p.batchId)?.batchNo : undefined) ??
      p.batchNo ??
      "";
    if (no && !out.includes(no)) out.push(no);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Antibiotic register: every sale line whose snapshot says antibiotic (no prompt needed)

export interface RegisterSaleItem {
  productId: string;
  productName: string;
  unit: string;
  /** Milli-units of `unit`. */
  qty: number;
  factor?: number | null;
  batches?: ReadonlyArray<{
    batchId: string | null;
    qty: number;
    batchNo?: string;
  }> | null;
  ph?: { rx: string; gen: string } | null;
}

export interface RegisterSale {
  id: string;
  invoiceNo: string;
  createdAt: string;
  createdBy: string;
  status?: string | null;
  items: readonly RegisterSaleItem[];
}

/** What the antibiotic register shows of a sale's Rx record (when one was captured). */
export interface RegisterRxFacts {
  saleId: string;
  patient?: { name?: string } | null;
  doctor?: { name?: string; regNo?: string } | null;
  /** The patient is not on this copy (a device that kept it without: see patientHidden rows). */
  patientHidden?: boolean;
}

export interface AntibioticRow {
  serial: number;
  saleId: string;
  itemIndex: number;
  /** The sale's time (ISO). */
  date: string;
  invoiceNo: string;
  patient: string;
  /**
   * The record of this sale has no patient on this copy (a device that kept it without, for
   * someone who may not see patients, and could not fetch it again yet): the screen says so
   * instead of a blank.
   */
  patientHidden: boolean;
  doctor: string;
  doctorRegNo: string;
  medicine: string;
  generic: string;
  batchNos: string[];
  /** Milli base units. */
  qtyBase: number;
  /** As sold: milli-units of `unit`. */
  qty: number;
  unit: string;
  /** The seller (user id; the screen shows the name). */
  seller: string;
  /** The sale was cancelled (struck through; it keeps its serial). */
  voided: boolean;
}

export function antibioticRegister(input: {
  sales: readonly RegisterSale[];
  rxBySale?: ReadonlyMap<string, RegisterRxFacts>;
  batches?: ReadonlyMap<string, RegisterBatchInfo>;
}): AntibioticRow[] {
  const rows: Omit<AntibioticRow, "serial">[] = [];
  for (const sale of [...input.sales].sort(byTimeThenId)) {
    const rx = input.rxBySale?.get(sale.id);
    sale.items.forEach((item, itemIndex) => {
      if (item.ph?.rx !== "antibiotic") return;
      rows.push({
        saleId: sale.id,
        itemIndex,
        date: sale.createdAt,
        invoiceNo: sale.invoiceNo,
        patient: rx?.patient?.name ?? "",
        patientHidden: !!rx?.patientHidden,
        doctor: rx?.doctor?.name ?? "",
        doctorRegNo: rx?.doctor?.regNo ?? "",
        medicine: item.productName,
        generic: item.ph.gen,
        batchNos: batchNosOf(item.batches, input.batches),
        qtyBase: stockQty({ qty: item.qty, factor: item.factor ?? 1 }),
        qty: item.qty,
        unit: item.unit,
        seller: sale.createdBy,
        voided: isVoided(sale),
      });
    });
  }
  return rows.map((r, i) => ({ serial: i + 1, ...r }));
}

// ---------------------------------------------------------------------------------------------
// Dispensing (Rx) register: every sale with an Rx captured

export interface RegisterRxRecord {
  id: string;
  saleId: string;
  invoiceNo: string;
  kinds: readonly string[];
  patient?: { name?: string; age?: number; phone?: string } | null;
  doctor?: { name?: string; regNo?: string; qualification?: string } | null;
  rxDate?: string;
  rxRef?: string;
  noRxReason?: string | null;
  repeat?: boolean;
  lines: ReadonlyArray<{ productName: string; qtyBase: number }>;
  flags?: readonly string[] | null;
  voided?: boolean | null;
  /** The patient was stripped for this viewer. */
  patientHidden?: boolean;
  createdBy: string;
  createdAt: string;
}

export interface DispensingRow {
  serial: number;
  saleId: string;
  date: string;
  invoiceNo: string;
  kinds: RxKind[];
  patient: string;
  /** As AntibioticRow.patientHidden. */
  patientHidden: boolean;
  patientAge: number | null;
  patientPhone: string;
  doctor: string;
  doctorRegNo: string;
  rxDate: string;
  rxRef: string;
  medicines: Array<{ name: string; qtyBase: number }>;
  noRxReason: string;
  repeat: boolean;
  flags: string[];
  seller: string;
  /** Its sale was cancelled: struck through, keeps its serial, its prescription released. */
  voided: boolean;
}

export function dispensingRegister(input: {
  records: readonly RegisterRxRecord[];
  /** Sales cancelled (when the record itself does not say so yet). */
  voidedSaleIds?: ReadonlySet<string>;
  /** Flags on the sales (rxReused, narcotic...), by sale id. */
  saleFlags?: ReadonlyMap<string, readonly string[]>;
}): DispensingRow[] {
  return [...input.records].sort(byTimeThenId).map((r, i) => ({
    serial: i + 1,
    saleId: r.saleId,
    date: r.createdAt,
    invoiceNo: r.invoiceNo,
    kinds: r.kinds.filter((k): k is RxKind =>
      ["antibiotic", "psychotropic", "narcotic", "rx"].includes(k),
    ),
    patient: r.patient?.name ?? "",
    patientHidden: !!r.patientHidden,
    patientAge: typeof r.patient?.age === "number" ? r.patient.age : null,
    patientPhone: r.patient?.phone ?? "",
    doctor: r.doctor?.name ?? "",
    doctorRegNo: r.doctor?.regNo ?? "",
    rxDate: r.rxDate ?? "",
    rxRef: r.rxRef ?? "",
    medicines: r.lines.map((l) => ({
      name: l.productName,
      qtyBase: l.qtyBase,
    })),
    noRxReason: r.noRxReason ?? "",
    repeat: !!r.repeat,
    flags: [
      ...new Set([
        ...(r.flags ?? []),
        ...(input.saleFlags?.get(r.saleId) ?? []),
      ]),
    ],
    seller: r.createdBy,
    voided: !!r.voided || !!input.voidedSaleIds?.has(r.saleId),
  }));
}

// ---------------------------------------------------------------------------------------------
// Controlled register: per product, ALL its movements with a running balance

export const CONTROLLED_KINDS = [
  "opening",
  "purchase",
  "purchaseVoid",
  "sale",
  "saleVoid",
  "saleReturn",
  "purchaseReturn",
  "returnVoid",
  "writeOff",
  "adjustment",
  "transfer",
  "count",
  "rebase",
] as const;
export type ControlledKind = (typeof CONTROLLED_KINDS)[number];

export interface RegisterMovement {
  id: string;
  productId: string;
  type: string;
  /** Signed milli base units. */
  qtyDelta: number;
  refType?: string | null;
  refId?: string | null;
  note?: string;
  batchId?: string | null;
  reason?: string;
  createdAt: string;
  createdBy: string;
}

/** What kind of entry a movement is in the register. */
export function controlledKindOf(
  m: Pick<RegisterMovement, "type" | "refType" | "reason">,
): ControlledKind {
  const ref = m.refType ?? "";
  if (ref === "return_void") return "returnVoid";
  if (ref === "count") return "count";
  switch (m.type) {
    case "opening":
      return "opening";
    case "purchase":
      return ref === "purchase_void" ? "purchaseVoid" : "purchase";
    case "sale":
      return "sale";
    case "sale_return":
      return ref === "sale_void" ? "saleVoid" : "saleReturn";
    case "purchase_return":
      return "purchaseReturn";
    case "damage":
      return "writeOff";
    case "transfer":
      return "transfer";
    case "rebase_out":
    case "rebase_in":
      return "rebase";
    default:
      return (WRITE_OFF_REASONS as readonly string[]).includes(m.reason ?? "")
        ? "writeOff"
        : "adjustment";
  }
}

export interface ControlledRow {
  serial: number;
  id: string;
  date: string;
  kind: ControlledKind;
  /** The sale, purchase or return it belongs to. */
  refId: string;
  /** Its number as written on the movement (invoice, purchase no.). */
  refNo: string;
  batchId: string | null;
  batchNo: string;
  /** Milli base units in (positive) and out (positive). */
  qtyIn: number;
  qtyOut: number;
  /** Stock after it (milli base units). */
  balance: number;
  reason: string;
  by: string;
  /** A sale since cancelled: struck through, keeps its serial (its cancellation is its own row). */
  struck: boolean;
}

/**
 * One product's register: its movements in time order (then id), each with the stock after it.
 * `openingBalance` is the stock before the first one given (0 when the list starts at the start).
 * The balance ends at the product's stock: a cancelled sale stays (struck) and its cancellation
 * puts the goods back as its own row.
 */
export function controlledRegister(
  movements: readonly RegisterMovement[],
  opts: {
    voidedSaleIds?: ReadonlySet<string>;
    openingBalance?: number;
    batches?: ReadonlyMap<string, RegisterBatchInfo>;
  } = {},
): ControlledRow[] {
  let balance = opts.openingBalance ?? 0;
  return [...movements].sort(byTimeThenId).map((m, i) => {
    balance += m.qtyDelta;
    const kind = controlledKindOf(m);
    return {
      serial: i + 1,
      id: m.id,
      date: m.createdAt,
      kind,
      refId: m.refId ?? "",
      refNo: m.note ?? "",
      batchId: m.batchId ?? null,
      batchNo: (m.batchId ? opts.batches?.get(m.batchId)?.batchNo : "") ?? "",
      qtyIn: Math.max(0, m.qtyDelta),
      qtyOut: Math.max(0, -m.qtyDelta),
      balance,
      reason: m.reason ?? "",
      by: m.createdBy,
      struck:
        kind === "sale" && !!m.refId && !!opts.voidedSaleIds?.has(m.refId),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Purchase register

export interface RegisterPurchaseItem {
  productId: string;
  productName: string;
  unit: string;
  /** Milli-units of `unit` paid for. */
  qty: number;
  /** Milli-units of `unit` that came free. */
  freeQty?: number;
  factor?: number | null;
  /** TP per one of `unit`. */
  unitCost: number;
  batchId?: string | null;
  batchNo?: string;
  expiry?: string | null;
  mrp?: number;
  mrpPer?: number;
}

export interface RegisterPurchase {
  id: string;
  purchaseNo: string;
  invoiceRef: string;
  supplierName: string;
  /** The day the goods came, "YYYY-MM-DD". */
  date: string;
  createdAt: string;
  status?: string | null;
  items: readonly RegisterPurchaseItem[];
}

export interface PurchaseRegisterRow {
  serial: number;
  purchaseId: string;
  itemIndex: number;
  date: string;
  supplier: string;
  invoiceRef: string;
  purchaseNo: string;
  product: string;
  manufacturer: string;
  batchNo: string;
  expiry: string;
  unit: string;
  /** Milli-units of `unit`, paid and free. */
  qty: number;
  freeQty: number;
  factor: number;
  /** TP per one of `unit`. */
  tp: number;
  /** The printed MRP for `mrpPer` base units (0: none). */
  mrp: number;
  mrpPer: number;
  voided: boolean;
}

export function purchaseRegister(input: {
  purchases: readonly RegisterPurchase[];
  /** The medicine's manufacturer (the catalog company, or the shop's text). */
  manufacturerOf?: (productId: string) => string;
  batches?: ReadonlyMap<string, RegisterBatchInfo>;
}): PurchaseRegisterRow[] {
  const sorted = [...input.purchases].sort(
    (a, b) =>
      (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || byTimeThenId(a, b),
  );
  const rows: Omit<PurchaseRegisterRow, "serial">[] = [];
  for (const p of sorted)
    p.items.forEach((item, itemIndex) => {
      const batch = item.batchId ? input.batches?.get(item.batchId) : undefined;
      rows.push({
        purchaseId: p.id,
        itemIndex,
        date: p.date,
        supplier: p.supplierName,
        invoiceRef: p.invoiceRef,
        purchaseNo: p.purchaseNo,
        product: item.productName,
        manufacturer: input.manufacturerOf?.(item.productId) ?? "",
        batchNo: item.batchNo || batch?.batchNo || "",
        expiry: item.expiry || batch?.expiry || "",
        unit: item.unit,
        qty: item.qty,
        freeQty: item.freeQty ?? 0,
        factor: item.factor ?? 1,
        tp: item.unitCost,
        mrp: item.mrp ?? 0,
        mrpPer: item.mrpPer ?? 0,
        voided: isVoided(p),
      });
    });
  return rows.map((r, i) => ({ serial: i + 1, ...r }));
}

// ---------------------------------------------------------------------------------------------
// Profit by company / product

export interface ProfitSaleItem {
  productId: string;
  productName: string;
  qty: number;
  factor?: number | null;
  listPrice: number;
  unitCost: number;
  /** What the line came to after its own discount (stored on the line). */
  lineTotal: number;
}

export interface ProfitSale {
  id: string;
  status?: string | null;
  deletedAt?: string | null;
  /** The bill discount. */
  discount: number;
  items: readonly ProfitSaleItem[];
}

export interface ProfitReturn {
  kind: string;
  refId: string;
  status?: string | null;
  lines: ReadonlyArray<{
    itemIndex: number;
    qty: number;
    factor?: number;
    qtyBase?: number;
    unitAmount: number;
    amount?: number;
  }>;
}

export interface ProfitRow {
  /** The group (a company id, or a product id); "" for medicines without a company. */
  key: string;
  /** Milli base units, net of returns. */
  qtyBase: number;
  /** What the goods are listed at (list price × qty) before any discount. */
  gross: number;
  /** Everything taken off: line discounts, price cuts and the bill discount's share. */
  discount: number;
  /** Net sales after returns. */
  revenue: number;
  /** The batch cost of what was sold (copied onto each line), after returns. */
  cost: number;
  profit: number;
  /** profit ÷ revenue in bp (null: no revenue). */
  marginBp: number | null;
}

/** A line's share of the bill discount taken off its total (the same split as src/reports/compute.ts). */
function lineNet(sale: ProfitSale, item: ProfitSaleItem): number {
  const gross = sale.items.reduce((sum, i) => sum + i.lineTotal, 0);
  if (sale.discount <= 0 || gross <= 0) return item.lineTotal;
  return item.lineTotal - Math.round((sale.discount * item.lineTotal) / gross);
}

/**
 * Revenue, discount, cost and margin per group: active sales of the period, less their returns made
 * in the period (`findSale` looks a returned sale up, also one before the period). Cancelled sales
 * and their returns are left out. `groupOf` puts a product in its group (its company: by product
 * id for "by product").
 */
export function profitBy(input: {
  sales: readonly ProfitSale[];
  returns?: readonly ProfitReturn[];
  findSale?: (id: string) => ProfitSale | undefined;
  groupOf: (productId: string) => string;
}): ProfitRow[] {
  const rows = new Map<string, ProfitRow>();
  const row = (productId: string) => {
    const key = input.groupOf(productId);
    let r = rows.get(key);
    if (!r) {
      r = {
        key,
        qtyBase: 0,
        gross: 0,
        discount: 0,
        revenue: 0,
        cost: 0,
        profit: 0,
        marginBp: null,
      };
      rows.set(key, r);
    }
    return r;
  };
  for (const sale of input.sales) {
    if (sale.status === "voided" || sale.deletedAt) continue;
    for (const item of sale.items) {
      const r = row(item.productId);
      const gross = lineTotal(item.listPrice, item.qty);
      const net = lineNet(sale, item);
      r.qtyBase += stockQty({ qty: item.qty, factor: item.factor ?? 1 });
      r.gross += gross;
      r.discount += Math.max(0, gross - net);
      r.revenue += net;
      r.cost += lineTotal(item.unitCost, item.qty);
    }
  }
  for (const ret of input.returns ?? []) {
    if (ret.kind !== "sale" || ret.status === "voided") continue;
    const sale = input.findSale?.(ret.refId);
    if (!sale || sale.status === "voided") continue;
    for (const line of ret.lines) {
      const item = sale.items[line.itemIndex];
      if (!item) continue;
      const factor = item.factor ?? 1;
      const base = returnLineBase(line, factor);
      const r = row(item.productId);
      r.qtyBase -= base;
      r.revenue -= line.amount ?? lineTotal(line.unitAmount, line.qty);
      r.cost -= divRound(item.unitCost * base, factor * 1000);
    }
  }
  return [...rows.values()]
    .map((r) => {
      const profit = r.revenue - r.cost;
      return { ...r, profit, marginBp: marginBp(r.revenue, r.cost) };
    })
    .sort((a, b) => b.revenue - a.revenue || (a.key < b.key ? -1 : 1));
}
