"use client";

import { create } from "zustand";

/**
 * What the pharmacy counter knows about the cart's medicines, and which of its sheets is open
 * (plan §8.3–§8.5). Filled only by the pharmacy counter (lazy, src/features/pharmacy/ui/counter):
 * on a grocery device nothing ever writes here, so the cart reads empty values and shows nothing.
 * Kept in memory only.
 */

/** A cart line's medicine, as the counter's rules read it. */
export interface CounterMedicine {
  productId: string;
  /** The class now (the catalog's, or the shop's stricter one) and the generic text. */
  ph: { rx: string; gen: string };
  /** The catalog company (for the company cap). */
  companyId?: string;
  /** The medicine's usual course, in whole base units (a warning below it). */
  courseQty?: number;
}

interface CounterUiState {
  /** By product id: the cart's medicines (none: not a medicine, or not loaded yet). */
  medicines: ReadonlyMap<string, CounterMedicine>;
  /** The chosen customer's own discount (bp), or null. */
  customerBp: number | null;
  /** The Rx sheet opened by hand (F8, the inline field's "more"). */
  rxOpen: boolean;
  /** The cart line whose alternatives are shown (Alt+A, "বিকল্প"), or null. */
  altFor: string | null;
  setMedicines: (medicines: ReadonlyMap<string, CounterMedicine>) => void;
  setCustomerBp: (bp: number | null) => void;
  openRx: () => void;
  closeRx: () => void;
  openAlt: (lineKey: string) => void;
  closeAlt: () => void;
}

const NONE: ReadonlyMap<string, CounterMedicine> = new Map();

export const useCounterUi = create<CounterUiState>((set) => ({
  medicines: NONE,
  customerBp: null,
  rxOpen: false,
  altFor: null,
  setMedicines: (medicines) => set({ medicines }),
  setCustomerBp: (customerBp) =>
    set((s) => (s.customerBp === customerBp ? {} : { customerBp })),
  openRx: () => set({ rxOpen: true }),
  closeRx: () => set({ rxOpen: false }),
  openAlt: (altFor) => set({ altFor }),
  closeAlt: () => set({ altFor: null }),
}));
