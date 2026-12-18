import { sha256 } from "@noble/hashes/sha2.js";
import type { Permission } from "@/auth/permissions";
import {
  type PharmacyPolicy,
  type RxLevel,
  type RxPolicyKind,
  rxLevelRank,
} from "./business-type";
import { base32 } from "./ids";
import { bnToEn } from "./numerals";
import { stockQty } from "./packs";

/**
 * Prescriptions at the counter (plan §8.5, N14): which classes ask for what, the narcotic gate, the
 * normalised reuse key, the Rx record a sale writes (`rxRecords/${saleId}:rx`), what a cashier
 * device may see of it, and the flags the server writes on a pushed sale. Pure, so the counter,
 * online `prepare`, the local and server `sale.create` and the registers all agree.
 *
 * The classes come only from the catalog (and a shop's stricter override) through the sale line's
 * `ph.rx` snapshot; nothing here knows which medicine is which.
 */

/** The classes an Rx record lists (otc and unknown never do). */
export const RX_KINDS = [
  "antibiotic",
  "psychotropic",
  "narcotic",
  "rx",
] as const;
export type RxKind = (typeof RX_KINDS)[number];
const isRxKind = (value: unknown): value is RxKind =>
  RX_KINDS.includes(value as RxKind);

const CONTROLLED: readonly RxPolicyKind[] = [
  "antibiotic",
  "psychotropic",
  "narcotic",
];
const isControlled = (value: unknown): value is RxPolicyKind =>
  CONTROLLED.includes(value as RxPolicyKind);

// ---------------------------------------------------------------------------------------------
// Ids and flags

/** The Rx record a sale writes: one per sale, `${saleId}:rx`. */
export const rxRecordId = (saleId: string) => `${saleId}:rx`;
/** The sale an Rx record belongs to (null: not an Rx record id). */
export const saleIdOfRxRecord = (id: string) =>
  id.endsWith(":rx") ? id.slice(0, -3) : null;

/** Flags the server writes on a pushed sale it accepts but would have blocked (N10). */
export const SALE_FLAG_CAP_EXCEEDED = "capExceeded";
/** A narcotic's prescription was already used on another sale (one purchase per Rx). */
export const SALE_FLAG_RX_REUSED = "rxReused";
/** A narcotic sold without the DNC licence or without the prescription's details. */
export const SALE_FLAG_NARCOTIC = "narcotic";
/** A class the shop set to `require` sold without the prescription's details. */
export const SALE_FLAG_RX_MISSING = "rxMissing";

/** Who sees the patient on an Rx record (devices and the online API strip it for anyone else). */
export const RX_PATIENT_PERMISSION: Permission = "report.view";

// ---------------------------------------------------------------------------------------------
// The captured prescription (the optional `rx` block of `sale.create`)

export interface RxPatient {
  name: string;
  age?: number;
  phone?: string;
}

export interface RxDoctor {
  name: string;
  /** BMDC registration no. (printed as typed, never localised). */
  regNo?: string;
  qualification?: string;
}

/** What the counter captured: the inline "রোগী / ডাক্তার" field or the Rx sheet. */
export interface RxBlock {
  patient: RxPatient;
  doctor: RxDoctor;
  /** The date on the prescription ("YYYY-MM-DD"). */
  rxDate?: string;
  /** The prescription's own no., if it has one. */
  rxRef?: string;
  /** "প্রেসক্রিপশন নেই": why there is none (a reason chip), for an `ask` class. */
  noRxReason?: string | null;
  /** A monthly / repeat prescription (a psychotropic refill): its reuse is expected. */
  repeat?: boolean;
}

const filled = (s: string | null | undefined) => !!s && s.trim() !== "";

/** The block says nothing (no patient, doctor, prescription or reason): the sale sends none. */
export const rxBlockIsEmpty = (rx: RxBlock | null | undefined) =>
  !rx ||
  !(
    filled(rx.patient?.name) ||
    filled(rx.patient?.phone) ||
    filled(rx.doctor?.name) ||
    filled(rx.doctor?.regNo) ||
    filled(rx.rxRef) ||
    filled(rx.rxDate) ||
    filled(rx.noRxReason)
  );

/** The block names a prescription (a patient or a doctor), not just "no prescription". */
export const rxBlockHasDetails = (rx: RxBlock | null | undefined) =>
  !!rx &&
  (filled(rx.patient?.name) ||
    filled(rx.doctor?.name) ||
    filled(rx.doctor?.regNo));

/**
 * The Rx sheet has nothing more to ask of this block (at Complete): it names a prescription, or
 * an `ask` bill already says why there is none (the reason chip, kept with the cart).
 */
export const rxSheetAnswered = (
  need: Pick<RxNeed, "level">,
  rx: RxBlock | null | undefined,
) => rxBlockHasDetails(rx) || (need.level === "ask" && filled(rx?.noRxReason));

// ---------------------------------------------------------------------------------------------
// What a cart needs

/** A sale line as far as prescriptions go: its register snapshot. */
export interface RxLine {
  ph?: { rx: string; gen?: string } | null;
}

/** The classes on these lines that an Rx record lists, in RX_KINDS order. */
export function rxKindsOf(lines: readonly RxLine[]): RxKind[] {
  const present = new Set(lines.map((l) => l.ph?.rx).filter(isRxKind));
  return RX_KINDS.filter((k) => present.has(k));
}

export interface RxNeed {
  /** The classes the lines hold (for the record). */
  kinds: RxKind[];
  /** The strictest level among the controlled classes present; null: none present. */
  level: RxLevel | null;
  /** The Rx sheet opens at Complete (an `ask`/`require` class, or a psychotropic, skippable). */
  sheet: boolean;
  /** The sheet may be closed without details (not `require`). */
  skippable: boolean;
  /** A narcotic is in the cart (licence and full details needed, reuse blocked). */
  narcotic: boolean;
  psychotropic: boolean;
  antibiotic: boolean;
}

/** What the cart needs, by the shop's levels (src/lib/business-type.ts rxLevelsOf). */
export function rxNeed(
  lines: readonly RxLine[],
  levels: PharmacyPolicy["rx"],
): RxNeed {
  const kinds = rxKindsOf(lines);
  let level: RxLevel | null = null;
  for (const k of kinds)
    if (isControlled(k)) {
      // A narcotic is always `require`, whatever a (hand-edited) level says.
      const l = k === "narcotic" ? "require" : levels[k];
      if (level === null || rxLevelRank(l) > rxLevelRank(level)) level = l;
    }
  const psychotropic = kinds.includes("psychotropic");
  return {
    kinds,
    level,
    sheet: level === "ask" || level === "require" || psychotropic,
    skippable: level !== "require",
    narcotic: kinds.includes("narcotic"),
    psychotropic,
    antibiotic: kinds.includes("antibiotic"),
  };
}

/** Why a cart may not be completed yet (i18n keys in the "pharmacy" namespace). */
export type RxProblem =
  /** "নারকোটিক্স লাইসেন্স ছাড়া বিক্রি করা যাবে না" */
  | "narcoticLicence"
  | "patientRequired"
  | "doctorRequired"
  | "regNoRequired"
  /**
   * A narcotic's prescription needs its date or its own no. as well: one purchase per prescription
   * is checked by the reuse key (rxKeyOf), and without either the same paper typed twice (once with
   * the date, once without) would give two keys, and two different prescriptions of the same
   * doctor and patient one key.
   */
  | "rxDateRequired"
  /** `ask`: give the prescription, or tap "প্রেসক্রিপশন নেই" with a reason. */
  | "rxOrReason";

/**
 * What stops the sale, by what the cart needs and what was captured: the narcotic gate (the DNC
 * licence), the fields a `require` class needs (patient, doctor, reg. no.) and an `ask` class's
 * prescription or reason. Empty: it may go. The device and online `prepare` block on any; the
 * server flags instead (serverRxFlags).
 */
export function rxProblems(
  need: RxNeed,
  rx: RxBlock | null | undefined,
  shop: { dncLicence: boolean },
): RxProblem[] {
  const problems: RxProblem[] = [];
  if (need.narcotic && !shop.dncLicence) problems.push("narcoticLicence");
  if (need.level === "require") {
    if (!filled(rx?.patient?.name)) problems.push("patientRequired");
    if (!filled(rx?.doctor?.name)) problems.push("doctorRequired");
    if (!filled(rx?.doctor?.regNo)) problems.push("regNoRequired");
    if (need.narcotic && !filled(rx?.rxDate) && !filled(rx?.rxRef))
      problems.push("rxDateRequired");
  } else if (
    need.level === "ask" &&
    !rxBlockHasDetails(rx) &&
    !filled(rx?.noRxReason)
  )
    problems.push("rxOrReason");
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Reuse (one purchase per prescription, NCA s.12(2))

/** Text as compared for reuse: NFKC, Bangla digits as ASCII, lower-case, spaces collapsed. */
export const normRxText = (s: string | null | undefined) =>
  bnToEn((s ?? "").normalize("NFKC"))
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/**
 * The prescription as one normalised text: doctor (reg. no., else name) | patient | Rx date | Rx
 * no. Null when it does not name a patient and a doctor (nothing to compare).
 */
export function rxKeyText(rx: RxBlock | null | undefined): string | null {
  if (!rx) return null;
  const doctor = normRxText(rx.doctor?.regNo) || normRxText(rx.doctor?.name);
  const patient = normRxText(rx.patient?.name);
  if (!doctor || !patient) return null;
  return [doctor, patient, normRxText(rx.rxDate), normRxText(rx.rxRef)].join(
    "|",
  );
}

const encoder = new TextEncoder();

/**
 * The reuse key stored on the Rx record (`rxKey`): a hash of rxKeyText, so the same prescription
 * typed on two devices gives the same key, and a cashier device can check reuse without ever
 * holding the patient's name. Undefined when there is nothing to compare.
 */
export function rxKeyOf(rx: RxBlock | null | undefined): string | undefined {
  const text = rxKeyText(rx);
  if (text === null) return undefined;
  return `rk_${base32(sha256(encoder.encode(text))).slice(0, 26)}`;
}

/**
 * Whether a record of these classes keeps the reuse key: only a narcotic's (one purchase per
 * prescription) or a psychotropic's (the repeat warning). Residual risk, accepted: the key is an
 * unsalted hash, so on a device that holds a stripped narcotic or psychotropic record the patient's
 * name could be guessed from a list of names; those records are few and owner-managed.
 */
export const rxKeyed = (kinds: readonly string[]) =>
  kinds.includes("narcotic") || kinds.includes("psychotropic");

/** An Rx record as the reuse check reads it. */
export interface RxReuseRecord {
  saleId: string;
  rxKey?: string | null;
  voided?: boolean | null;
}

/**
 * The other, live sales that used this prescription. A voided sale releases its prescription (its
 * record is `voided`, or its sale is in `voidedSaleIds`).
 */
export function rxReuses<R extends RxReuseRecord>(
  key: string | null | undefined,
  records: Iterable<R>,
  opts: {
    excludeSaleId?: string;
    voidedSaleIds?: ReadonlySet<string>;
  } = {},
): R[] {
  if (!key) return [];
  const out: R[] = [];
  for (const r of records)
    if (
      r.rxKey === key &&
      r.saleId !== opts.excludeSaleId &&
      !r.voided &&
      !opts.voidedSaleIds?.has(r.saleId)
    )
      out.push(r);
  return out;
}

/**
 * What a reused prescription means: a narcotic is blocked; a psychotropic warns with the
 * "মাসিক / রিপিট প্রেসক্রিপশন" chip (none once ticked as a repeat); anything else is fine.
 */
export function rxReuseVerdict(
  need: Pick<RxNeed, "narcotic" | "psychotropic">,
  reused: boolean,
  repeat?: boolean,
): "ok" | "warn" | "block" {
  if (!reused) return "ok";
  if (need.narcotic) return "block";
  if (need.psychotropic && !repeat) return "warn";
  return "ok";
}

/**
 * The flags the server writes on a pushed sale (it never refuses one for these, N10): a narcotic
 * without the shop's DNC licence or the prescription's details (`narcotic`), its prescription used
 * on another live sale (`rxReused`), and any other `require` class sold without the details
 * (`rxMissing`).
 */
export function serverRxFlags(
  lines: readonly RxLine[],
  rx: RxBlock | null | undefined,
  gate: { dncLicence: boolean; rx: PharmacyPolicy["rx"] },
  reused: boolean,
): string[] {
  const need = rxNeed(lines, gate.rx);
  const problems = rxProblems(need, rx, gate);
  const flags: string[] = [];
  if (need.narcotic && problems.length > 0) flags.push(SALE_FLAG_NARCOTIC);
  else if (problems.length > 0) flags.push(SALE_FLAG_RX_MISSING);
  if (need.narcotic && reused) flags.push(SALE_FLAG_RX_REUSED);
  return flags;
}

// ---------------------------------------------------------------------------------------------
// The record a sale writes (rxRecords/${saleId}:rx)

export interface RxRecordLine {
  /** The sale line's index. */
  itemIndex: number;
  productId: string;
  productName: string;
  /** The batches it came from (none: the pool, or a product without batches). */
  batchIds: string[];
  /** Milli base units. */
  qtyBase: number;
  /** The class at sale time. */
  rx: string;
}

/** An Rx record's own fields (the sync bookkeeping, version and syncSeq, is added by the writer). */
export interface RxRecordFields {
  id: string;
  saleId: string;
  invoiceNo: string;
  kinds: RxKind[];
  patient: RxPatient;
  doctor: RxDoctor;
  rxDate?: string;
  rxRef?: string;
  rxKey?: string;
  noRxReason?: string | null;
  repeat?: boolean;
  lines: RxRecordLine[];
  createdBy: string;
  createdAt: string;
}

/** A sale line as the record reads it. */
export interface RxSaleLine extends RxLine {
  productId: string;
  productName: string;
  qty: number;
  factor?: number | null;
  batches?: ReadonlyArray<{ batchId: string | null }> | null;
}

/**
 * The record a sale with an `rx` block writes (the device in `sale.create`, the server whenever
 * `rx` is present, regardless of the shop's type). It lists the sale's medicines (lines with a
 * `ph` snapshot; every line when none has one) and the key the reuse check compares.
 */
export function rxRecordOf(sale: {
  id: string;
  invoiceNo: string;
  createdBy: string;
  createdAt: string;
  rx: RxBlock;
  lines: readonly RxSaleLine[];
}): RxRecordFields {
  const medicines = sale.lines.some((l) => l.ph)
    ? (l: RxSaleLine) => !!l.ph
    : () => true;
  const lines: RxRecordLine[] = [];
  sale.lines.forEach((l, itemIndex) => {
    if (!medicines(l)) return;
    lines.push({
      itemIndex,
      productId: l.productId,
      productName: l.productName,
      batchIds: [
        ...new Set(
          (l.batches ?? [])
            .map((b) => b.batchId)
            .filter((id): id is string => !!id),
        ),
      ],
      qtyBase: stockQty({ qty: l.qty, factor: l.factor ?? 1 }),
      rx: l.ph?.rx ?? "",
    });
  });
  const { rx } = sale;
  const kinds = rxKindsOf(sale.lines);
  // Only where reuse is checked (a narcotic blocks, a psychotropic warns): the key is a plain hash
  // of the doctor, the patient, the date and the no., and a record that keeps the doctor, date and
  // no. but not the patient (a cashier's copy) leaves only the patient's name to guess. The large
  // antibiotic and general prescription volume carries none.
  const rxKey = rxKeyed(kinds) ? rxKeyOf(rx) : undefined;
  const patient: RxPatient = { name: rx.patient?.name?.trim() ?? "" };
  if (rx.patient?.age !== undefined) patient.age = rx.patient.age;
  if (filled(rx.patient?.phone)) patient.phone = rx.patient.phone?.trim();
  const doctor: RxDoctor = { name: rx.doctor?.name?.trim() ?? "" };
  if (filled(rx.doctor?.regNo)) doctor.regNo = rx.doctor.regNo?.trim();
  if (filled(rx.doctor?.qualification))
    doctor.qualification = rx.doctor.qualification?.trim();
  return {
    id: rxRecordId(sale.id),
    saleId: sale.id,
    invoiceNo: sale.invoiceNo,
    kinds,
    patient,
    doctor,
    ...(filled(rx.rxDate) ? { rxDate: rx.rxDate?.trim() } : {}),
    ...(filled(rx.rxRef) ? { rxRef: rx.rxRef?.trim() } : {}),
    ...(rxKey ? { rxKey } : {}),
    ...(filled(rx.noRxReason) ? { noRxReason: rx.noRxReason?.trim() } : {}),
    ...(rx.repeat ? { repeat: true } : {}),
    lines,
    createdBy: sale.createdBy,
    createdAt: sale.createdAt,
  };
}

/**
 * An Rx record as someone without RX_PATIENT_PERMISSION may hold it: the patient's name, age and
 * phone gone (`patientHidden`), everything else kept (the reuse key is a hash). Used by the pull,
 * the online `shape()` and the device's own copy for a cashier.
 */
export function stripRxPatient<R extends { patient?: RxPatient | null }>(
  record: R,
): R & { patient: RxPatient; patientHidden: true } {
  return { ...record, patient: { name: "" }, patientHidden: true };
}

/** The record as a viewer may see it. */
export const rxRecordForViewer = <R extends { patient?: RxPatient | null }>(
  record: R,
  canSeePatients: boolean,
): R & { patientHidden?: boolean } =>
  canSeePatients ? record : stripRxPatient(record);

/** Rx serials are worked out when printed or exported, never stored: by createdAt, then id. */
export const rxSerialOrder = (
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
) =>
  a.createdAt < b.createdAt
    ? -1
    : a.createdAt > b.createdAt
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

// ---------------------------------------------------------------------------------------------
// The receipt

/** The bill has an antibiotic ("সম্পূর্ণ কোর্স শেষ করুন" on those lines). */
export const hasAntibiotic = (lines: readonly RxLine[]) =>
  lines.some((l) => l.ph?.rx === "antibiotic");

/** A line that prints the course note. */
export const printsCourseNote = (line: RxLine) => line.ph?.rx === "antibiotic";

/** The receipt prints a signature line: an antibiotic bill, when the policy says so (Q6). */
export const printsSignatureLine = (
  lines: readonly RxLine[],
  policy: Pick<PharmacyPolicy, "receiptSignatureLine">,
) => policy.receiptSignatureLine && hasAntibiotic(lines);

/**
 * A line sells less than the medicine's usual course (`courseQty` on its pharmacy record, in WHOLE
 * base units: 14 tablets): the counter warns, never blocks. `qtyBase` is milli base units (the
 * line's qty × factor). No course set: never.
 */
export const shortOfCourse = (
  qtyBase: number,
  courseQty: number | null | undefined,
) =>
  typeof courseQty === "number" && courseQty > 0 && qtyBase < courseQty * 1000;
