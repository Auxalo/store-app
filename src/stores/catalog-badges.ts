"use client";

import { create } from "zustand";

/**
 * The medicine catalog's update badges ("আপডেট আছে", plan §4.7), by product id, for the product
 * list. Filled only by the pharmacy's feeder (src/features/pharmacy/ui/catalog-updates.tsx), so a
 * grocery list reads an empty map and shows nothing. Kept in memory only.
 */
export type CatalogBadge = "update" | "stripSize";

interface CatalogBadgesState {
  badges: ReadonlyMap<string, CatalogBadge>;
  setBadges: (badges: ReadonlyMap<string, CatalogBadge>) => void;
}

export const useCatalogBadges = create<CatalogBadgesState>((set) => ({
  badges: new Map(),
  setBadges: (badges) => set({ badges }),
}));
