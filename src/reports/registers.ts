import * as z from "zod";
import { marginBp } from "@/lib/discount-cap";
import {
  type AntibioticRow,
  antibioticRegister,
  type ControlledRow,
  controlledRegister,
  type DispensingRow,
  dispensingRegister,
  type ProfitReturn,
  type ProfitRow,
  type ProfitSale,
  type PurchaseRegisterRow,
  profitBy,
  purchaseRegister,
  type RegisterBatchInfo,
  type RegisterMovement,
  type RegisterPurchase,
  type RegisterRxRecord,
  type RegisterSale,
} from "@/lib/registers";

/**
 * The pharmacy registers (antibiotic, dispensing, controlled, purchase) and the profit by company /
 * product report (plan §10, Phase 2), assembled from plain records. The device (offline mode,
 * src/reports/registers-local.ts) and the server (online mode) read the same records for the same
 * question and hand them to these functions, so both give the same rows; parity tests hold them to
 * it. The row rules themselves are in src/lib/registers.ts.
 *
 * Serials are worked out here, over the period asked for (first of the period = 1), never stored.
 * The controlled register's running balance starts from the stock before the period.
 */

export const REGISTER_KINDS = [
  "antibiotic",
  "dispensing",
  "controlled",
  "purchase",
] as const;
export type RegisterKind = (typeof REGISTER_KINDS)[number];

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** A register question (also the online route's query: `/api/reports/registers?kind=…`). */
export const registerParamsSchema = z
  .object({
    kind: z.enum(REGISTER_KINDS),
    /** Shop days, inclusive. */
    from: ymd,
    to: ymd,
    /** The controlled register is per product. */
    productId: z.string().min(1).max(64).optional(),
  })
  .refine((p) => p.from <= p.to, { message: "from after to" });
export type RegisterParams = z.infer<typeof registerParamsSchema>;

export type RegisterReport =
  | { kind: "antibiotic"; rows: AntibioticRow[] }
  | { kind: "dispensing"; rows: DispensingRow[] }
  | {
      kind: "controlled";
      productId: string | null;
      /** Stock before the period (milli base units). */
      openingBalance: number;
      rows: ControlledRow[];
    }
  | { kind: "purchase"; rows: PurchaseRegisterRow[] };

/** A sale as the registers read it: its lines inside, its flags (the server's notes). */
export interface RegisterSaleDoc extends RegisterSale {
  flags?: readonly string[] | null;
}

/**
 * Antibiotic register: every line sold whose snapshot says antibiotic, in the period's sales, with
 * the patient and doctor when the sale captured a prescription. `rxRecords` as the viewer may see
 * them (stripped of the patient for someone who may not).
 */
export function antibioticReport(input: {
  sales: readonly RegisterSaleDoc[];
  rxRecords: readonly RegisterRxRecord[];
  batches?: ReadonlyMap<string, RegisterBatchInfo>;
}): RegisterReport {
  return {
    kind: "antibiotic",
    rows: antibioticRegister({
      sales: input.sales.filter((s) =>
        s.items.some((i) => i.ph?.rx === "antibiotic"),
      ),
      rxBySale: new Map(input.rxRecords.map((r) => [r.saleId, r])),
      batches: input.batches,
    }),
  };
}

/**
 * Dispensing register: every prescription captured in the period. `sales` are those records' sales
 * as far as known (a cancelled one releases its Rx; their flags show).
 */
export function dispensingReport(input: {
  rxRecords: readonly RegisterRxRecord[];
  sales: ReadonlyArray<
    Pick<RegisterSaleDoc, "id" | "status"> & {
      flags?: readonly string[] | null;
    }
  >;
}): RegisterReport {
  const voided = new Set(
    input.sales.filter((s) => s.status === "voided").map((s) => s.id),
  );
  const flags = new Map<string, readonly string[]>();
  for (const s of input.sales)
    if (s.flags?.length) flags.set(s.id, [...s.flags]);
  return {
    kind: "dispensing",
    rows: dispensingRegister({
      records: input.rxRecords,
      voidedSaleIds: voided,
      saleFlags: flags,
    }),
  };
}

/**
 * Controlled register: one product's movements in the period (all of them: purchase, sale, return,
 * cancellation, write-off, transfer, count), with the stock before the period (`before`: the sum of
 * its earlier movements) and the running balance. `voidedSaleIds`: the sales among them since
 * cancelled (struck through).
 */
export function controlledReport(input: {
  productId: string | null;
  movements: readonly RegisterMovement[];
  before: number;
  voidedSaleIds: ReadonlySet<string>;
  batches?: ReadonlyMap<string, RegisterBatchInfo>;
}): RegisterReport {
  return {
    kind: "controlled",
    productId: input.productId,
    openingBalance: input.before,
    rows: input.productId
      ? controlledRegister(input.movements, {
          voidedSaleIds: input.voidedSaleIds,
          openingBalance: input.before,
          batches: input.batches,
        })
      : [],
  };
}

/** Purchase register: every line bought in the period (by the day the goods came). */
export function purchaseReport(input: {
  purchases: readonly RegisterPurchase[];
  manufacturerOf?: (productId: string) => string;
  batches?: ReadonlyMap<string, RegisterBatchInfo>;
}): RegisterReport {
  return {
    kind: "purchase",
    rows: purchaseRegister(input),
  };
}

/** The sale ids a list of movements belongs to (for "which of them were cancelled"). */
export const saleIdsOfMovements = (movements: readonly RegisterMovement[]) => [
  ...new Set(
    movements
      .filter((m) => m.type === "sale" && m.refId)
      .map((m) => m.refId as string),
  ),
];

/** The batch ids a register needs the numbers of. */
export function batchIdsOf(input: {
  sales?: readonly RegisterSale[];
  movements?: readonly RegisterMovement[];
  purchases?: readonly RegisterPurchase[];
}): string[] {
  const ids = new Set<string>();
  for (const s of input.sales ?? [])
    for (const i of s.items)
      for (const b of i.batches ?? []) if (b.batchId) ids.add(b.batchId);
  for (const m of input.movements ?? []) if (m.batchId) ids.add(m.batchId);
  for (const p of input.purchases ?? [])
    for (const i of p.items) if (i.batchId) ids.add(i.batchId);
  return [...ids];
}

/** What the registers need of batches, by id. */
export const batchInfoMap = (
  batches: ReadonlyArray<{ id: string; batchNo: string; expiry: string }>,
): Map<string, RegisterBatchInfo> =>
  new Map(batches.map((b) => [b.id, { batchNo: b.batchNo, expiry: b.expiry }]));

// ---------------------------------------------------------------------------------------------
// Profit by company / product (profit.view)

export const PROFIT_GROUPS = ["company", "product"] as const;
export type ProfitGroup = (typeof PROFIT_GROUPS)[number];

export const profitParamsSchema = z
  .object({
    by: z.enum(PROFIT_GROUPS).default("company"),
    from: ymd,
    to: ymd,
  })
  .refine((p) => p.from <= p.to, { message: "from after to" });
export type ProfitParams = z.infer<typeof profitParamsSchema>;

/** What groups a medicine by company: its catalog company, else the shop's own text. */
export interface ProfitPharmacyFacts {
  productId: string;
  companyId?: string | null;
  company?: string | null;
}

/**
 * A product's company key: the catalog company's id, else `t:` and the company as the shop typed
 * it, else "" (not a medicine, or no company known). The screen shows the catalog's name, the text,
 * or "কোম্পানি নেই".
 */
export function companyKeyOf(ph: ProfitPharmacyFacts | undefined): string {
  if (!ph) return "";
  if (ph.companyId) return ph.companyId;
  const text = (ph.company ?? "").trim();
  return text ? `t:${text}` : "";
}

/**
 * What a profit row's group is called, on screen and in the CSV: a product's name, a catalog
 * company's name, the company text typed on the medicine (`t:`), or `noCompany` for none. A name
 * not known (yet) falls back to the key.
 */
export function profitGroupLabel(
  key: string,
  by: ProfitGroup,
  names: {
    productName: (id: string) => string | undefined;
    companyName: (id: string) => string | undefined;
    noCompany: string;
  },
): string {
  if (by === "product") return names.productName(key) ?? key;
  if (key.startsWith("t:")) return key.slice(2);
  if (!key) return names.noCompany;
  return names.companyName(key) || key;
}

export interface ProfitReport {
  by: ProfitGroup;
  rows: ProfitRow[];
  /** All groups together. */
  total: Omit<ProfitRow, "key">;
}

/**
 * Revenue, discount, cost and margin per company or product: the period's sales less the returns
 * made in the period (`older`: sales returned in the period but made before it).
 */
export function profitReport(input: {
  by: ProfitGroup;
  sales: readonly ProfitSale[];
  returns: readonly ProfitReturn[];
  older?: readonly ProfitSale[];
  pharmacy: readonly ProfitPharmacyFacts[];
}): ProfitReport {
  const known = new Map<string, ProfitSale>();
  for (const s of input.older ?? []) known.set(s.id, s);
  for (const s of input.sales) known.set(s.id, s);
  const company = new Map(
    input.pharmacy.map((ph) => [ph.productId, companyKeyOf(ph)]),
  );
  const rows = profitBy({
    sales: input.sales,
    returns: input.returns,
    findSale: (id) => known.get(id),
    groupOf:
      input.by === "product"
        ? (productId) => productId
        : (productId) => company.get(productId) ?? "",
  });
  const total = rows.reduce(
    (t, r) => ({
      qtyBase: t.qtyBase + r.qtyBase,
      gross: t.gross + r.gross,
      discount: t.discount + r.discount,
      revenue: t.revenue + r.revenue,
      cost: t.cost + r.cost,
      profit: t.profit + r.profit,
      marginBp: null,
    }),
    {
      qtyBase: 0,
      gross: 0,
      discount: 0,
      revenue: 0,
      cost: 0,
      profit: 0,
      marginBp: null as number | null,
    },
  );
  total.marginBp = marginBp(total.revenue, total.cost);
  return { by: input.by, rows, total };
}

/** Sale ids returned in the period that are not among the period's sales. */
export const olderReturnedSaleIds = (
  sales: ReadonlyArray<{ id: string }>,
  returns: ReadonlyArray<{ kind: string; refId: string }>,
) => {
  const have = new Set(sales.map((s) => s.id));
  return [
    ...new Set(
      returns
        .filter((r) => r.kind === "sale" && !have.has(r.refId))
        .map((r) => r.refId),
    ),
  ];
};

// ---------------------------------------------------------------------------------------------
// Export

/**
 * A register as CSV columns (header keys are i18n keys in the "registers" namespace). Money in taka
 * (poisha / 100), as every export. `hiddenPatient`: the words for a patient this copy does not
 * hold (AntibioticRow.patientHidden), instead of a blank.
 */
export function registerCsvRows(
  report: RegisterReport,
  options: { hiddenPatient?: string } = {},
): Array<Record<string, string | number>> {
  const patientOf = (r: { patient: string; patientHidden?: boolean }) =>
    r.patientHidden && !r.patient ? (options.hiddenPatient ?? "") : r.patient;
  switch (report.kind) {
    case "antibiotic":
      return report.rows.map((r) => ({
        serial: r.serial,
        date: r.date,
        invoice: r.invoiceNo,
        patient: patientOf(r),
        doctor: r.doctor,
        regNo: r.doctorRegNo,
        medicine: r.medicine,
        generic: r.generic,
        batch: r.batchNos.join(" "),
        qtyBase: r.qtyBase / 1000,
        seller: r.seller,
        voided: r.voided ? 1 : 0,
      }));
    case "dispensing":
      return report.rows.map((r) => ({
        serial: r.serial,
        date: r.date,
        invoice: r.invoiceNo,
        kinds: r.kinds.join(" "),
        patient: patientOf(r),
        age: r.patientAge ?? "",
        phone: r.patientPhone,
        doctor: r.doctor,
        regNo: r.doctorRegNo,
        rxDate: r.rxDate,
        rxRef: r.rxRef,
        medicines: r.medicines
          .map((m) => `${m.name} × ${m.qtyBase / 1000}`)
          .join("; "),
        noRxReason: r.noRxReason,
        flags: r.flags.join(" "),
        seller: r.seller,
        voided: r.voided ? 1 : 0,
      }));
    case "controlled":
      return report.rows.map((r) => ({
        serial: r.serial,
        date: r.date,
        kind: r.kind,
        ref: r.refNo,
        batch: r.batchNo,
        qtyIn: r.qtyIn / 1000,
        qtyOut: r.qtyOut / 1000,
        balance: r.balance / 1000,
        reason: r.reason,
        by: r.by,
        voided: r.struck ? 1 : 0,
      }));
    case "purchase":
      return report.rows.map((r) => ({
        serial: r.serial,
        date: r.date,
        supplier: r.supplier,
        invoice: r.invoiceRef,
        purchaseNo: r.purchaseNo,
        product: r.product,
        manufacturer: r.manufacturer,
        batch: r.batchNo,
        expiry: r.expiry,
        unit: r.unit,
        qty: r.qty / 1000,
        freeQty: r.freeQty / 1000,
        tp: r.tp / 100,
        mrp: r.mrp / 100,
        mrpPer: r.mrpPer,
        voided: r.voided ? 1 : 0,
      }));
  }
}
