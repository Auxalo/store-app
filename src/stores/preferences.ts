"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { defaultLocale, type Locale } from "@/i18n/config";
import { DEFAULT_TIME_ZONE } from "@/lib/constants";
import { type CurrencyCode, DEFAULT_CURRENCY_CODE } from "@/lib/currency";
import type { NumeralSystem } from "@/lib/format";

export type ReceiptPaper = "58mm" | "80mm" | "a4";

/** The receipt printer chosen on this device (the paper width is `receiptPaper`). */
export interface PrinterPrefs {
  /**
   * How the receipt reaches it; null until someone has chosen. "windows" is a USB printer
   * installed in Windows: printed through Windows (one tap once the setup is done, see
   * src/lib/print/windows-setup.ts).
   */
  via: "serial" | "ble" | "usb" | "rawbt" | "windows" | "system" | null;
  /** Shown to people. */
  name?: string;
  /** A Bluetooth Low Energy device's id or a USB printer's key, to find it again. */
  id?: string;
  /** Print by itself as soon as a sale is saved. */
  autoPrint: boolean;
}

interface PreferencesState {
  locale: Locale;
  numerals: NumeralSystem;
  timeZone: string;
  receiptPaper: ReceiptPaper;
  printer: PrinterPrefs;
  /** Sticker size (mm) for product labels on this device, and whether the price is printed on them. */
  labelSize: { w: number; h: number };
  labelShowPrice: boolean;
  /** The shop's name on top of each label. */
  labelShowShop: boolean;
  /** A pharmacy's labels say the MRP and the nearest expiry (src/lib/labels/shelf-line.ts). */
  labelShowShelf: boolean;
  /**
   * What labels are printed on: a sticker roll, a receipt roll or A4 (src/lib/labels/label-sheet.ts).
   * null until chosen: then it follows the receipt printer set up on this device.
   */
  labelPaper: "label" | "80mm" | "58mm" | "a4" | null;
  setLabelPaper: (paper: "label" | "80mm" | "58mm" | "a4") => void;
  setLabelSize: (size: { w: number; h: number }) => void;
  setLabelShowPrice: (show: boolean) => void;
  setLabelShowShop: (show: boolean) => void;
  setLabelShowShelf: (show: boolean) => void;
  /** The dashboard's store-worth amounts are shown as dots until tapped. */
  hideWorth: boolean;
  /** The shop's currency, copied here from its settings so money shows right at first paint. */
  currency: CurrencyCode;
  setCurrency: (currency: CurrencyCode) => void;
  /** The shop's time zone, copied here from its settings. */
  setTimeZone: (timeZone: string) => void;
  setLocale: (locale: Locale) => void;
  setNumerals: (numerals: NumeralSystem) => void;
  setReceiptPaper: (paper: ReceiptPaper) => void;
  setPrinter: (printer: Partial<PrinterPrefs>) => void;
  clearPrinter: () => void;
  setHideWorth: (hide: boolean) => void;
}

/**
 * Tiny UI preferences only (spec §17 allows localStorage for these). Business data
 * never goes here — it lives in IndexedDB.
 */
export const usePreferences = create<PreferencesState>()(
  persist(
    (set) => ({
      locale: defaultLocale,
      numerals: "auto",
      timeZone: DEFAULT_TIME_ZONE,
      receiptPaper: "80mm",
      printer: { via: null, autoPrint: false },
      labelSize: { w: 40, h: 30 },
      labelShowPrice: false,
      labelShowShop: false,
      labelShowShelf: false,
      labelPaper: null,
      setLabelPaper: (labelPaper) => set({ labelPaper }),
      setLabelSize: (labelSize) => set({ labelSize }),
      setLabelShowPrice: (labelShowPrice) => set({ labelShowPrice }),
      setLabelShowShop: (labelShowShop) => set({ labelShowShop }),
      setLabelShowShelf: (labelShowShelf) => set({ labelShowShelf }),
      hideWorth: false,
      currency: DEFAULT_CURRENCY_CODE,
      setCurrency: (currency) => set({ currency }),
      setTimeZone: (timeZone) => set({ timeZone }),
      setLocale: (locale) => set({ locale }),
      setNumerals: (numerals) => set({ numerals }),
      setReceiptPaper: (receiptPaper) => set({ receiptPaper }),
      setPrinter: (printer) =>
        set((s) => ({ printer: { ...s.printer, ...printer } })),
      clearPrinter: () =>
        set((s) => ({
          printer: { via: null, autoPrint: s.printer.autoPrint },
        })),
      setHideWorth: (hideWorth) => set({ hideWorth }),
    }),
    { name: "sa.prefs", version: 1 },
  ),
);
