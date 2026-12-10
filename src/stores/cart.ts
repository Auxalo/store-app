"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { getLocalDb } from "@/db/local/db";
import type { Product } from "@/db/local/types";
import type { CashRoundingSetting } from "@/lib/business-type";
import { newId } from "@/lib/ids";
import { divRound } from "@/lib/money";
import {
  costFor,
  defaultLevelFactor,
  type Level,
  levelOfFactor,
  levelsOf,
  listPriceFor,
  mrpOf,
  type PriceRef,
  priceCeiling,
  stockQty,
} from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import { computeTotals, roundingFor } from "@/lib/sale-math";
import { NO_TAX_CONFIG, type TaxConfig, taxForProduct } from "@/lib/tax";
import type { UnitCode } from "@/lib/units";
import type { PaymentMethod } from "@/schemas/sale";

export interface CartLine {
  /** Identifies the line on screen (the same product can appear on several lines). */
  key: string;
  productId: string;
  productName: string;
  productNameBn: string;
  unit: UnitCode;
  /** Milli-units. */
  qty: number;
  listPrice: number;
  unitPrice: number;
  unitCost: number;
  discount: number;
  /** Milli-units in stock when the line was added: only for the "not enough in stock" warning. */
  stock?: number;
  /** The product's tax choice ("" = shop default, "none", or a category id); see src/lib/tax.ts. */
  taxId?: string;
  /** The product's category, for a tax linked to it. */
  categoryId?: string | null;
  // Pack levels (pharmacy). All absent on a grocery line: one unit, factor 1, no MRP, no default
  // discount, so such a line is exactly what it always was.
  /** Base units in one of `unit` (a strip of 10 tablets: 10). Absent = 1. */
  factor?: number;
  /** The MRP the line is priced from (sent with the sale, so the server honours that price). */
  priceRef?: PriceRef;
  /** What the line needs to switch level: the product's base unit, levels and per-base prices. */
  pack?: LinePack;
  /**
   * The line's discount as a share of its amount, in basis points (500 = 5%): `discount` is
   * worked out from it whenever the quantity, unit or price changes. Absent = a fixed `discount`.
   */
  discountBp?: number;
  /** Where that share came from: the shop's default discount, or typed in by the cashier. */
  discountSource?: "default" | "manual";
  /** The product's own limit on its discount (0 = never discounted; absent = none). */
  maxDiscountBp?: number;
}

/** A product with pack levels, as a cart line remembers it. */
export interface LinePack {
  baseUnit: UnitCode;
  levels: Level[];
  sellingPrice: number;
  purchasePrice: number;
  mrp?: number;
  mrpPer?: number;
}

/** The milli BASE units a line takes off the shelf (qty x factor). */
export const lineStockQty = (l: CartLine) => stockQty(l);

/** A line's discount from its share (basis points), on what the line comes to before it. */
const discountFromBp = (unitPrice: number, qty: number, bp: number) =>
  divRound(lineTotal(unitPrice, qty) * bp, 10_000);

/** The line again with its discount worked out from its share, when it has one. */
function withDiscount(line: CartLine): CartLine {
  if (line.discountBp === undefined) return line;
  return {
    ...line,
    discount: discountFromBp(line.unitPrice, line.qty, line.discountBp),
  };
}

/** How a product is added to the cart (pharmacy): the level and the default discount. */
export interface AddOptions {
  /** The level to sell in (base units in one); default: the strip if it has one, else its unit. */
  factor?: number;
  /** The default discount for this product, in basis points (0 = none). */
  discountBp?: number;
}

interface CartContents {
  lines: CartLine[];
  customerId: string | null;
  customerName: string;
  /** Cart-level discount in poisha. */
  discount: number;
  /** The chosen customer's store credit (what they paid ahead), in poisha. Refreshed from their record. */
  credit: number;
  /** Pay with that store credit first (on by default; the cashier can untick it). */
  useCredit: boolean;
  /** Money received, or null for "exactly the total". */
  tendered: number | null;
  /** The extra handed over beyond the bill stays on the customer's account (instead of change). */
  keepExtra: boolean;
  paymentMethod: PaymentMethod;
  notes: string;
}

export interface HeldCart extends CartContents {
  id: string;
  heldAt: string;
}

/** The ids of a sale being sent. A retry of the same cart reuses them, so it is never rung up twice. */
export interface SaleAttempt {
  saleId: string;
  operationId: string;
  fingerprint: string;
}

interface CartState extends CartContents {
  held: HeldCart[];
  attempt: SaleAttempt | null;
  /**
   * A sale is on its way to the server or the database. Until it is done the cart cannot change
   * (hold, remove, edit...): a change in that moment would be wiped, or leave a copy of the sold
   * items on hold. Not saved with the cart.
   */
  saving: boolean;
  setSaving: (saving: boolean) => void;
  setAttempt: (attempt: SaleAttempt | null) => void;
  addProduct: (product: Product, qty?: number, options?: AddOptions) => void;
  setQty: (key: string, qty: number) => void;
  /** Sells the line in another level of its product (same count, repriced). */
  setLevel: (key: string, factor: number) => void;
  /** The cashier's own discount on a line, as a share in basis points. */
  setLineDiscountBp: (key: string, bp: number) => void;
  setUnitPrice: (key: string, unitPrice: number) => void;
  removeLine: (key: string) => void;
  setCustomer: (id: string | null, name: string, credit?: number) => void;
  setCredit: (credit: number) => void;
  setUseCredit: (use: boolean) => void;
  setDiscount: (discount: number) => void;
  setTendered: (tendered: number | null) => void;
  setKeepExtra: (keep: boolean) => void;
  setPaymentMethod: (method: PaymentMethod) => void;
  setNotes: (notes: string) => void;
  clear: () => void;
  hold: () => void;
  resume: (id: string) => void;
  discardHeld: (id: string) => void;
}

const empty: CartContents = {
  lines: [],
  customerId: null,
  customerName: "",
  discount: 0,
  credit: 0,
  useCredit: true,
  tendered: null,
  keepExtra: false,
  paymentMethod: "cash",
  notes: "",
};

const contentsOf = (s: CartContents): CartContents => ({
  lines: s.lines,
  customerId: s.customerId,
  customerName: s.customerName,
  discount: s.discount,
  credit: s.credit,
  useCredit: s.useCredit,
  tendered: s.tendered,
  keepExtra: s.keepExtra,
  paymentMethod: s.paymentMethod,
  notes: s.notes,
});

/** The cart is kept in the device database, so a reload, crash or power cut never loses it. */
const dexieStorage = createJSONStorage(() => ({
  getItem: async (name: string) => {
    const row = await getLocalDb().drafts.get(name);
    return (row?.value as string | undefined) ?? null;
  },
  setItem: async (name: string, value: string) => {
    await getLocalDb().drafts.put({ key: name, value });
  },
  removeItem: async (name: string) => {
    await getLocalDb().drafts.delete(name);
  },
}));

export const useCart = create<CartState>()(
  persist(
    (set, get) => ({
      ...empty,
      held: [],
      attempt: null,
      saving: false,
      setSaving: (saving) => set({ saving }),
      setAttempt: (attempt) => set({ attempt }),

      addProduct: (product, qty = 1000, options = {}) =>
        set((s) => {
          if (s.saving) return {};
          // The level it is sold in (a product without packs: its own unit, factor 1).
          const level =
            levelOfFactor(
              product,
              options.factor ?? defaultLevelFactor(product),
            ) ?? levelsOf(product)[0];
          const factor = level.base;
          const listPrice = listPriceFor(product, factor);
          const bp = Math.max(0, options.discountBp ?? 0);
          // Tapping the same product again adds to its line when that line is in the same unit and
          // was not repriced or given a discount of its own (the default discount does not count).
          const same = s.lines.find(
            (l) =>
              l.productId === product.id &&
              l.unit === level.unit &&
              (l.factor ?? 1) === factor &&
              l.unitPrice === listPrice &&
              (l.discountBp === undefined
                ? l.discount === 0 && bp === 0
                : l.discountSource === "default" && l.discountBp === bp),
          );
          // It moves to the end (the newest), which the cart shows at the top.
          if (same)
            return {
              lines: [
                ...s.lines.filter((l) => l !== same),
                withDiscount({ ...same, qty: same.qty + qty }),
              ],
            };
          const mrp = mrpOf(product);
          const packed = (product.packs?.length ?? 0) > 0;
          const line: CartLine = {
            key: newId(),
            productId: product.id,
            productName: product.name,
            productNameBn: "",
            unit: level.unit,
            qty,
            listPrice,
            unitPrice: listPrice,
            // A cashier is not sent purchase prices; the server fills the cost in from its own records.
            unitCost: costFor(
              { purchasePrice: product.purchasePrice ?? 0 },
              factor,
            ),
            discount: 0,
            stock: product.stock,
            taxId: product.taxId ?? "",
            categoryId: product.categoryId ?? null,
            // Only what a pharmacy line needs: a grocery line stays exactly as it was.
            ...(factor !== 1 ? { factor } : {}),
            ...(mrp ? { priceRef: { batchId: null, ...mrp } } : {}),
            ...(packed ? { pack: linePack(product) } : {}),
            ...(typeof product.maxDiscountBp === "number"
              ? { maxDiscountBp: product.maxDiscountBp }
              : {}),
            ...(bp > 0
              ? { discountBp: bp, discountSource: "default" as const }
              : {}),
          };
          return { lines: [...s.lines, withDiscount(line)] };
        }),

      setQty: (key, qty) =>
        set((s) =>
          s.saving
            ? {}
            : {
                lines: s.lines.map((l) =>
                  l.key === key ? withDiscount({ ...l, qty }) : l,
                ),
              },
        ),
      setLevel: (key, factor) =>
        set((s) => {
          if (s.saving) return {};
          return {
            lines: s.lines.map((l) => {
              if (l.key !== key || !l.pack || (l.factor ?? 1) === factor)
                return l;
              const level = l.pack.levels.find((v) => v.base === factor);
              if (!level) return l;
              // Same count, the new unit's price (a price typed for the old unit no longer fits).
              const listPrice = listPriceFor(l.pack, factor);
              const { factor: _old, ...rest } = l;
              return withDiscount({
                ...rest,
                ...(factor !== 1 ? { factor } : {}),
                unit: level.unit,
                listPrice,
                unitPrice: listPrice,
                unitCost: costFor(l.pack, factor),
              });
            }),
          };
        }),
      setLineDiscountBp: (key, bp) =>
        set((s) =>
          s.saving
            ? {}
            : {
                lines: s.lines.map((l) => {
                  if (l.key !== key) return l;
                  // Never more than the product allows (0 = never discounted).
                  const cap = Math.max(0, l.maxDiscountBp ?? 10_000);
                  const share = Math.min(Math.max(0, Math.round(bp)), cap);
                  return withDiscount({
                    ...l,
                    discountBp: share,
                    discountSource: "manual",
                  });
                }),
              },
        ),
      setUnitPrice: (key, unitPrice) =>
        set((s) =>
          s.saving
            ? {}
            : {
                lines: s.lines.map((l) => {
                  if (l.key !== key) return l;
                  // A line priced from an MRP is never sold above it (the sale would be refused).
                  const ceiling = priceCeiling(l);
                  const price =
                    ceiling === null ? unitPrice : Math.min(unitPrice, ceiling);
                  return withDiscount({ ...l, unitPrice: price });
                }),
              },
        ),
      removeLine: (key) =>
        set((s) =>
          s.saving ? {} : { lines: s.lines.filter((l) => l.key !== key) },
        ),
      setCustomer: (customerId, customerName, credit = 0) =>
        set((s) =>
          s.saving
            ? {}
            : { customerId, customerName, credit: customerId ? credit : 0 },
        ),
      setCredit: (credit) =>
        set((s) => (s.saving || s.credit === credit ? {} : { credit })),
      setUseCredit: (useCredit) => set((s) => (s.saving ? {} : { useCredit })),
      setDiscount: (discount) => set((s) => (s.saving ? {} : { discount })),
      setTendered: (tendered) => set((s) => (s.saving ? {} : { tendered })),
      setKeepExtra: (keepExtra) => set((s) => (s.saving ? {} : { keepExtra })),
      setPaymentMethod: (paymentMethod) =>
        set((s) => (s.saving ? {} : { paymentMethod })),
      setNotes: (notes) => set((s) => (s.saving ? {} : { notes })),
      clear: () => set((s) => (s.saving ? {} : { ...empty, attempt: null })),

      hold: () => {
        const s = get();
        if (s.saving || s.lines.length === 0) return;
        set({
          held: [
            ...s.held,
            { ...contentsOf(s), id: newId(), heldAt: new Date().toISOString() },
          ],
          ...empty,
        });
      },
      resume: (id) =>
        set((s) => {
          const target = s.held.find((h) => h.id === id);
          if (!target || s.saving) return {};
          // The cart being replaced goes on hold rather than being lost.
          const parked =
            s.lines.length > 0
              ? [
                  {
                    ...contentsOf(s),
                    id: newId(),
                    heldAt: new Date().toISOString(),
                  },
                ]
              : [];
          const { id: _id, heldAt: _heldAt, ...contents } = target;
          return {
            ...contents,
            held: [...s.held.filter((h) => h.id !== id), ...parked],
          };
        }),
      discardHeld: (id) =>
        set((s) => ({ held: s.held.filter((h) => h.id !== id) })),
    }),
    {
      name: "pos-cart",
      version: 1,
      storage: dexieStorage,
      // Hydrated explicitly on the POS screen: pages are prerendered, where there is no database.
      skipHydration: true,
      partialize: (s) => ({
        ...contentsOf(s),
        held: s.held,
        attempt: s.attempt,
      }),
    },
  ),
);

/** What a line of a product with packs keeps, so it can be switched to another level. */
function linePack(product: Product): LinePack {
  const mrp = mrpOf(product);
  return {
    baseUnit: product.unit,
    levels: levelsOf(product),
    sellingPrice: product.sellingPrice,
    purchasePrice: product.purchasePrice ?? 0,
    ...(mrp ?? {}),
  };
}

/** The cart's lines with the tax each is sold with (none when the shop has tax off). */
export function taxedLines(lines: CartLine[], tax: TaxConfig) {
  return lines.map((l) => ({
    ...l,
    ...taxForProduct(l.taxId, tax, l.categoryId),
  }));
}

/**
 * The rounding a cart gets. `rounding`: the shop's (see useCashRounding), or just a step, which
 * rounds to the nearest as before (0 = none).
 */
export function cartRounding(
  lines: Parameters<typeof roundingFor>[0],
  discount: number,
  rounding: CashRoundingSetting | number,
  taxInclusive: boolean,
): number {
  const { mode, step } =
    typeof rounding === "number"
      ? { mode: "nearest" as const, step: rounding }
      : rounding;
  return roundingFor(lines, discount, step, taxInclusive, mode);
}

/**
 * Totals for the cart as it stands. `rounding`: the shop's cash rounding (a step alone = nearest;
 * 0 = none); `tax`: the shop's tax setup.
 */
export function cartTotals(
  s: CartContents,
  rounding: CashRoundingSetting | number = 0,
  tax: TaxConfig = NO_TAX_CONFIG,
) {
  const lines = taxedLines(s.lines, tax);
  return computeTotals(
    lines,
    s.discount,
    s.tendered ?? Number.MAX_SAFE_INTEGER,
    s.customerId && s.useCredit ? s.credit : 0,
    cartRounding(lines, s.discount, rounding, tax.inclusive),
    tax.inclusive,
  );
}
