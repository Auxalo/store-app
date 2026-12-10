"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useEffect, useMemo, useState } from "react";
import { cachedBusinessType, rememberBusinessType } from "@/auth/session-cache";
import { getLocalDb } from "@/db/local/db";
import { useFormat } from "@/i18n/use-format";
import {
  BUSINESS_TYPE_SETTING_KEY,
  type BusinessType,
  CASH_ROUNDING_SETTING_KEY,
  type CashRoundingSetting,
  effectiveCashRounding,
  isBusinessType,
  PHARMACY_POLICY_SETTING_KEY,
  type PharmacyPolicy,
  pharmacyPolicyOf,
} from "@/lib/business-type";

/** One shop setting's saved value from the device database; null when absent, undefined while loading. */
function useSettingValue(key: string): unknown {
  const row = useLiveQuery(
    async () => (await getLocalDb().settings.get(key)) ?? null,
    [key],
  );
  return row === undefined ? undefined : (row?.value ?? null);
}

/**
 * What kind of shop this is, and whether that is already known for sure: the shop's own
 * `store.businessType` setting on this device (synced, works offline) once it has been read; until
 * then what the server last said about the store (cached with the profile, also for the moments
 * before the setting has synced to a new device), else a grocery shop.
 */
function useBusinessTypeRead(): { businessType: BusinessType; known: boolean } {
  const saved = useSettingValue(BUSINESS_TYPE_SETTING_KEY);
  // Read once: the cached profile only matters until the setting arrives, and pages under (app)
  // render on the device only (after the sign-in check), never on the server.
  const [cached] = useState(() => cachedBusinessType());
  // The cache follows the setting (a switch made on this or another device), so the next start
  // opens as the right kind of shop even before the setting is read.
  useEffect(() => {
    if (isBusinessType(saved)) rememberBusinessType(saved);
  }, [saved]);
  if (isBusinessType(saved)) return { businessType: saved, known: true };
  return { businessType: cached ?? "retail", known: saved !== undefined };
}

/** What kind of shop this is (see useBusinessTypeRead): never waits, may briefly be the cached kind. */
export function useBusinessType(): BusinessType {
  return useBusinessTypeRead().businessType;
}

/**
 * What kind of shop this is, or undefined while the device's own setting is still being read. For
 * a screen that takes a one-time decision from it (a new product's default unit), which the
 * cached kind could get wrong right after a switch.
 */
export function useKnownBusinessType(): BusinessType | undefined {
  const { businessType, known } = useBusinessTypeRead();
  return known ? businessType : undefined;
}

/** The pharmacy's own rules (defaults until the owner sets them). */
export function usePharmacyPolicy(): PharmacyPolicy {
  const saved = useSettingValue(PHARMACY_POLICY_SETTING_KEY);
  return useMemo(() => pharmacyPolicyOf(saved), [saved]);
}

/**
 * How this shop rounds a bill: its own `store.cashRounding` setting; else a pharmacy rounds to the
 * whole taka without going above MRP; else the currency's step (euro to 5 cents, taka not at all),
 * exactly as before.
 */
export function useCashRounding(): CashRoundingSetting {
  const saved = useSettingValue(CASH_ROUNDING_SETTING_KEY);
  const businessType = useBusinessType();
  const currency = useFormat().currency;
  return useMemo(
    () =>
      effectiveCashRounding({
        setting: saved ?? undefined,
        businessType,
        currency,
      }),
    [saved, businessType, currency],
  );
}
