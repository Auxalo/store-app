"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * When this device last finished the weekly expiry check (pharmacy, plan §9.5): the shelf is
 * counted batch by batch for what expires soon. The dashboard reminds when it is a week old.
 */
interface PharmacyCheckState {
  /** "YYYY-MM-DD" in the shop, or null when never done here. */
  lastCheck: string | null;
  markChecked: (day: string) => void;
}

export const usePharmacyCheck = create<PharmacyCheckState>()(
  persist(
    (set) => ({
      lastCheck: null,
      markChecked: (day) => set({ lastCheck: day }),
    }),
    { name: "pharmacy-check" },
  ),
);

/** Days between the weekly checks. */
export const EXPIRY_CHECK_EVERY_DAYS = 7;
