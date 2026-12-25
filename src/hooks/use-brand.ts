"use client";

import { useSyncExternalStore } from "react";
import { type Brand, brandFor, DEFAULT_BRAND } from "@/config/brand";
import { usePreferences } from "@/stores/preferences";

/** The address never changes while a page is open, so there is nothing to listen to. */
const never = () => () => undefined;
const here = () => brandFor(window.location.hostname);
const onServer = () => DEFAULT_BRAND;

/**
 * The brand of the address the app is opened on (src/config/brand.ts). Pages are static, so what
 * the server rendered is the default brand; the browser then says which it is.
 */
export const useBrand = (): Brand =>
  useSyncExternalStore(never, here, onServer);

/** The app's name on this address, in the app's language. */
export function useBrandName(): string {
  const brand = useBrand();
  return usePreferences((s) => s.locale) === "bn" ? brand.nameBn : brand.name;
}

/** A page title as this brand writes it: the app's name in it becomes the brand's. */
export const brandedTitle = (title: string, brand: Brand): string =>
  brand.key === "default" || title.includes(brand.name)
    ? title
    : title.replaceAll(DEFAULT_BRAND.name, brand.name);
