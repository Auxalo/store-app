"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useTranslations } from "next-intl";
import { useCallback, useMemo } from "react";
import { getLocalDb } from "@/db/local/db";
import {
  pharmacyReceiptHeader,
  receiptBatchLine,
  receiptShowsBatch,
  saleDay,
} from "@/features/pharmacy/core/receipt";
import { useFormat } from "@/i18n/use-format";
import {
  PHARMACY_PROFILE_SETTING_KEY,
  type PharmacyProfile,
  pharmacyProfileOf,
} from "@/lib/business-type";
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
  const words = useMemo(
    () => ({
      licence: t("licence"),
      pharmacist: t("pharmacist"),
      regNo: t("regNo"),
      grade: t("grade"),
      bin: t("bin"),
      batch: t("batch"),
      expiry: t("expiry"),
    }),
    [t],
  );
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
            words,
          )
        : [],
    [pharmacy, profile, timeZone, words],
  );
  const batchLine = useCallback<PharmacyReceipt["batchLine"]>(
    (item) =>
      showBatch && item.batches?.length
        ? receiptBatchLine(item.batches, words, digits)
        : null,
    [showBatch, words, digits],
  );
  return useMemo(() => ({ header, batchLine }), [header, batchLine]);
}
