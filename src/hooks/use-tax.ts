"use client";

import { useMemo } from "react";
import { TAX_SETTING_KEY, type TaxConfig, taxConfigOf } from "@/lib/tax";
import { useSetting } from "./use-setting";

/** The shop's tax setup (synced setting) and a way to save it. Tax is off until the shop turns it on. */
export function useTaxSetting() {
  const setting = useSetting<Record<string, never> | null>(
    TAX_SETTING_KEY,
    null,
  );
  const config = useMemo(() => taxConfigOf(setting.value), [setting.value]);
  const save = setting.set as unknown as (next: TaxConfig) => Promise<void>;
  return { config, save };
}

/** Just the tax setup, for screens that only read it. */
export function useTaxConfig(): TaxConfig {
  return useTaxSetting().config;
}
