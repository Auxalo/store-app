"use client";

import { useEffect } from "react";
import { useSavedCurrency, useSavedTimeZone } from "@/hooks/use-shop-currency";
import { usePreferences } from "@/stores/preferences";

/**
 * Keeps the device's copy of the shop's currency (used to show money at first paint) in step with
 * the shop's synced setting. A shop that never chose one is in taka.
 */
export function CurrencySync() {
  const saved = useSavedCurrency();
  const setCurrency = usePreferences((s) => s.setCurrency);
  useEffect(() => {
    if (saved) setCurrency(saved);
  }, [saved, setCurrency]);
  // The shop's time zone, the same way (a shop that never chose one is on Dhaka time).
  const zone = useSavedTimeZone();
  const setTimeZone = usePreferences((s) => s.setTimeZone);
  useEffect(() => {
    if (zone) setTimeZone(zone);
  }, [zone, setTimeZone]);
  return null;
}
