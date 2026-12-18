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

/** What "ঘাটতিতে যোগ" (add to the short list) opens with: the item, and who asked. */
export interface ShortListPrefill {
  name: string;
  productId?: string | null;
  catalogId?: string | null;
  companyId?: string | null;
  customerId?: string | null;
  customerName?: string;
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
  /** "ঘাটতিতে যোগ" open with this (the counter's search, an alternatives sheet), or null. */
  shortListFor: ShortListPrefill | null;
  setMedicines: (medicines: ReadonlyMap<string, CounterMedicine>) => void;
  setCustomerBp: (bp: number | null) => void;
  openRx: () => void;
  closeRx: () => void;
  openAlt: (lineKey: string) => void;
  closeAlt: () => void;
  openShortList: (prefill: ShortListPrefill) => void;
  closeShortList: () => void;
}

const NONE: ReadonlyMap<string, CounterMedicine> = new Map();

export const useCounterUi = create<CounterUiState>((set) => ({
  medicines: NONE,
  customerBp: null,
  rxOpen: false,
  altFor: null,
  shortListFor: null,
  setMedicines: (medicines) => set({ medicines }),
  setCustomerBp: (customerBp) =>
    set((s) => (s.customerBp === customerBp ? {} : { customerBp })),
  openRx: () => set({ rxOpen: true }),
  closeRx: () => set({ rxOpen: false }),
  openAlt: (altFor) => set({ altFor }),
  closeAlt: () => set({ altFor: null }),
  openShortList: (shortListFor) => set({ shortListFor, altFor: null }),
  closeShortList: () => set({ shortListFor: null }),
}));
