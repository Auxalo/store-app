"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useTranslations } from "next-intl";
import { useCallback, useMemo } from "react";
import { can, type Role } from "@/auth/permissions";
import { useRecord } from "@/data/hooks";
import { getLocalDb } from "@/db/local/db";
import type { ReturnDoc } from "@/db/local/types";
import {
  pharmacyReceiptHeader,
  type ReceiptExchange,
  receiptBatchLine,
  receiptExchangeLines,
  receiptExchangeOf,
  receiptShowsBatch,
  saleDay,
} from "@/features/pharmacy/core/receipt";
import { useFormat } from "@/i18n/use-format";
import {
  PHARMACY_PROFILE_SETTING_KEY,
  type PharmacyProfile,
  pharmacyProfileOf,
} from "@/lib/business-type";
import {
  printsCourseNote,
  printsSignatureLine,
  RX_PATIENT_PERMISSION,
  type RxLine,
} from "@/lib/rx";
import { usePreferences } from "@/stores/preferences";
import { useBusinessType, usePharmacyPolicy } from "./use-business-type";

/** The pharmacy's licences and pharmacists (a synced shop setting; empty until the owner fills it). */
export function usePharmacyProfile(): PharmacyProfile {
  const row = useLiveQuery(
    () => getLocalDb().settings.get(PHARMACY_PROFILE_SETTING_KEY),
    [],
  );
  return useMemo(() => pharmacyProfileOf(row?.value), [row]);
}

/**
 * The patient's name a sale's prescription captured (its Rx record, in a sale record's
 * `extra.rxRecords`), for the receipt; "" when none, or when this person may not see patients
 * (`role`: the person working now, whatever the record holds).
 */
export function rxPatientName(
  extra: Record<string, ReadonlyArray<Record<string, unknown>>> | undefined,
  role: Role | undefined,
): string {
  if (!can(role, RX_PATIENT_PERMISSION)) return "";
  const record = extra?.rxRecords?.[0] as
    | { patient?: { name?: string }; patientHidden?: boolean }
    | undefined;
  if (!record || record.patientHidden) return "";
  return (record.patient?.name ?? "").trim();
}

/** A sale line as the receipt's notes read it. */
export interface ReceiptNoteLine extends RxLine {
  lineNote?: string;
}

/**
 * The exchange a sale's receipt speaks of, from the return made with it. `ready` is false only
 * while that is being read (an automatic print waits for it); an ordinary sale reads nothing.
 */
export function useReceiptExchange(
  sale: { exchangeOf?: string | null; paid: number } | null | undefined,
): { exchange: ReceiptExchange | undefined; ready: boolean } {
  const id = sale?.exchangeOf ?? null;
  const loaded = useRecord("returns", id);
  if (!sale || !id) return { exchange: undefined, ready: true };
  const ret = loaded.record as unknown as
    | (Pick<
        ReturnDoc,
        "returnNo" | "total" | "cashBack" | "credited" | "settlement"
      > & { status?: string })
    | null
    | undefined;
  return {
    exchange:
      ret && ret.status !== "voided"
        ? receiptExchangeOf(ret, sale.paid)
        : undefined,
    ready: loaded.status !== "loading",
  };
}

/** What a pharmacy adds to a receipt; for a grocery shop, nothing (both give empty answers). */
export interface PharmacyReceipt {
  /** Lines under the shop's name (licence, pharmacist on duty that day, BIN). */
  header: (sale: { createdAt: string }) => string[];
  /** The batch line under a sale line, or null. */
  batchLine: (item: {
    batches?: ReadonlyArray<{
      batchId: string | null;
      batchNo?: string;
      expiry?: string;
    }>;
  }) => string | null;
  /**
   * Small lines under a sale line: its note ("(Napa-র বদলে)") and, on an antibiotic, "সম্পূর্ণ কোর্স
   * শেষ করুন". Read from the sale itself (its lines' snapshots), never from the shop's kind now.
   */
  lineNotes: (item: ReceiptNoteLine) => string[];
  /**
   * Lines at the bottom: the patient's name when a prescription was captured, and the signature
   * line on an antibiotic bill when the shop prints it. An exchange first says what came back and
   * the difference that changed hands.
   */
  footer: (
    items: readonly RxLine[],
    patientName?: string,
    exchange?: ReceiptExchange,
  ) => string[];
}

/**
 * The pharmacy part of a receipt, for the three receipts (printed, on screen, shared): the same
 * words and the same rules in each. Batch lines follow the shop's "batch on the receipt" choice
 * and are never on 58 mm paper; `paper` overrides this device's paper (the shared text has none).
 */
export function usePharmacyReceipt(paper?: string): PharmacyReceipt {
  const pharmacy = useBusinessType() === "pharmacy";
  const t = useTranslations("pharmacy.receipt");
  const f = useFormat();
  const profile = usePharmacyProfile();
  const policy = usePharmacyPolicy();
  const devicePaper = usePreferences((s) => s.receiptPaper);
  const timeZone = usePreferences((s) => s.timeZone);
  const showBatch = receiptShowsBatch(policy, paper ?? devicePaper);
  const note = useTranslations("receipt");
  const digits = useCallback(
    (text: string) => text.replace(/\d/g, (d) => f.integer(Number(d))),
    [f],
  );
  const header = useCallback(
    (sale: { createdAt: string }) =>
      pharmacy
        ? pharmacyReceiptHeader(
            profile,
            saleDay(sale.createdAt, timeZone),
            // Asked for here only: a grocery's device does not have the pharmacy's texts.
            {
              licence: t("licence"),
              pharmacist: t("pharmacist"),
              regNo: t("regNo"),
              grade: t("grade"),
              bin: t("bin"),
            },
          )
        : [],
    [pharmacy, profile, timeZone, t],
  );
  const lineNotes = useCallback<PharmacyReceipt["lineNotes"]>(
    (item) => {
      const out: string[] = [];
      if (item.lineNote?.trim()) out.push(`(${item.lineNote.trim()})`);
      if (printsCourseNote(item)) out.push(note("courseNote"));
      return out;
    },
    [note],
  );
  const footer = useCallback<PharmacyReceipt["footer"]>(
    (items, patientName, exchange) => {
      const out: string[] = [];
      if (exchange) {
        out.push(
          ...receiptExchangeLines(
            exchange,
            {
              returned: note("exchangeReturned", { no: exchange.returnNo }),
              paid: note("exchangePaid"),
              given: note("exchangeGiven"),
              credited: note("exchangeCredited"),
            },
            (amount) => f.money(amount, "always"),
          ),
        );
      }
      if (patientName?.trim())
        out.push(`${note("patient")}: ${patientName.trim()}`);
      if (printsSignatureLine(items, policy))
        out.push(`${note("signature")}: ____________________`);
      return out;
    },
    [note, policy, f],
  );
  const batchLine = useCallback<PharmacyReceipt["batchLine"]>(
    (item) =>
      showBatch && item.batches?.length
        ? receiptBatchLine(
            item.batches,
            { batch: note("batch"), expiry: note("expiry") },
            digits,
          )
        : null,
    [showBatch, note, digits],
  );
  return useMemo(
    () => ({ header, batchLine, lineNotes, footer }),
    [header, batchLine, lineNotes, footer],
  );
}
