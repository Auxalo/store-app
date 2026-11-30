"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { getLocalDb } from "@/db/local/db";
import {
  CURRENCY_SETTING_KEY,
  type CurrencyCode,
  currencyCodeOf,
} from "@/lib/currency";
import { TIME_ZONE_SETTING_KEY, timeZoneOf } from "@/lib/time-zone";

/**
 * The currency saved in the shop's settings, read from the device database (so it works offline).
 * undefined while loading; taka when the shop never chose one.
 */
export function useSavedCurrency(): CurrencyCode | undefined {
  const row = useLiveQuery(
    async () => (await getLocalDb().settings.get(CURRENCY_SETTING_KEY)) ?? null,
    [],
  );
  return row === undefined ? undefined : currencyCodeOf(row?.value);
}

/** The time zone saved in the shop's settings (device database); undefined while loading, Dhaka when never chosen. */
export function useSavedTimeZone(): string | undefined {
  const row = useLiveQuery(
    async () =>
      (await getLocalDb().settings.get(TIME_ZONE_SETTING_KEY)) ?? null,
    [],
  );
  return row === undefined ? undefined : timeZoneOf(row?.value);
}
