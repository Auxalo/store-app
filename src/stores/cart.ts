"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { CommandArgs } from "@/commands/definitions";
import { getLocalDb } from "@/db/local/db";
import type { Product } from "@/db/local/types";
import type { AllocationPart, LineAllocation } from "@/lib/batches";
import type { CashRoundingSetting } from "@/lib/business-type";
import { exchangeTender } from "@/lib/counter-returns";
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
import type { RxBlock } from "@/lib/rx";
import { computeTotals, roundingFor } from "@/lib/sale-math";
import { NO_TAX_CONFIG, type TaxConfig, taxForProduct } from "@/lib/tax";
import type { UnitCode } from "@/lib/units";
import type { PaymentMethod } from "@/schemas/sale";

export type DiscountSource = "default" | "customer" | "clearance" | "manual";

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
  /**
   * Where that share came from: the shop's default discount, the customer's own discount (pharmacy,
   * set by an owner or manager; both follow the shop's rules as they change), a clearance a manager
   * put on its batches, or the cashier.
   */
  discountSource?: DiscountSource;
  /**
   * The clearance share of the batches it comes from (a manager's, for near-expiry stock; plan
   * §8.4): given without a PIN. Absent = none (not every unit of the line is clearance stock).
   */
  clearanceBp?: number;
  /** The product's own limit on its discount (0 = never discounted; absent = none). */
  maxDiscountBp?: number;
  // Batches (pharmacy). All absent on a line of a product that does not keep batches.
  /** The product keeps its stock in batches: the line is allocated (first expiry first). */
  trackBatch?: true;
  /** The batch the cashier chose for this line (Alt+B); absent = first expiry first. */
  pinnedBatchId?: string;
  /** Where its base units come from, as last worked out (sent with the sale). */
  batches?: AllocationPart[];
  /** What that allocation said about the line (shown under it). */
  alloc?: LineAllocNotice;
  /** A higher price the line would now have (its batches' MRP went up): asked at Complete. */
  priceUp?: number;
  /** A note printed under the line ("Napa-র বদলে": sold in place of another medicine). */
  lineNote?: string;
}

/** What an allocation says about a line on screen. */
export interface LineAllocNotice {
  splitNotice?: true;
  pinnedShort?: true;
  blocked?: LineAllocation["blocked"];
  needsManager?: true;
}

/** A line's new allocation (see allocateCart), by line key. */
export interface LineAllocUpdate {
  key: string;
  allocation: LineAllocation;
  /** The clearance share of its batches today (src/lib/clearance.ts lineClearanceBp); absent = 0. */
  clearanceBp?: number;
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

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * A line with its new allocation: its batches, what the allocation says about it, the MRP it is
 * priced from and its price. A line priced for the first time (no batches yet) or now cheaper takes
 * the new price; a higher one waits for the cashier (`priceUp`). A price the cashier typed below
 * the list price stays, never above the new price. The same line comes back when nothing changed.
 */
function withAllocation(line: CartLine, a: LineAllocation): CartLine {
  const notice: LineAllocNotice = {
    ...(a.splitNotice ? { splitNotice: true as const } : {}),
    ...(a.pinnedShort ? { pinnedShort: true as const } : {}),
    ...(a.blocked ? { blocked: a.blocked } : {}),
    ...(a.needsManager ? { needsManager: true as const } : {}),
  };
  const fresh = line.batches === undefined;
  const overridden = line.unitPrice !== line.listPrice;
  let listPrice = line.listPrice;
  let unitPrice = line.unitPrice;
  let priceUp: number | undefined;
  if (fresh || a.unitPrice <= line.listPrice) {
    listPrice = a.unitPrice;
    unitPrice = overridden
      ? Math.min(line.unitPrice, a.unitPrice)
      : a.unitPrice;
  } else priceUp = a.unitPrice;
  const priceRef = a.priceRef ?? undefined;
  if (
    !fresh &&
    same(line.batches, a.batches) &&
    same(line.alloc ?? {}, notice) &&
    same(line.priceRef, priceRef) &&
    line.listPrice === listPrice &&
    line.unitPrice === unitPrice &&
    line.priceUp === priceUp
  )
    return line;
  const { priceUp: _up, alloc: _alloc, priceRef: _ref, ...rest } = line;
  return withDiscount({
    ...rest,
    batches: a.batches,
    ...(Object.keys(notice).length > 0 ? { alloc: notice } : {}),
    ...(priceRef ? { priceRef } : {}),
    listPrice,
    unitPrice,
    ...(priceUp !== undefined ? { priceUp } : {}),
  });
}

/**
 * A line with the clearance share of its batches: a discount smaller than it becomes it, unless the
 * cashier set one by hand; when the batches no longer have one, the line is back to the shop's rules
 * (the counter applies them again). The same line comes back when nothing changed.
 */
function withClearance(line: CartLine, bp: number): CartLine {
  const own = line.clearanceBp ?? 0;
  const followed = line.discountSource === "clearance";
  if (bp <= 0) {
    if (own === 0) return line;
    const { clearanceBp: _gone, ...rest } = line;
    return followed
      ? withDiscount({ ...rest, discountBp: 0, discountSource: "default" })
      : rest;
  }
  const takes =
    line.discountSource !== "manual" &&
    (followed ? line.discountBp !== bp : (line.discountBp ?? 0) < bp);
  if (own === bp && !takes) return line;
  return takes
    ? withDiscount({
        ...line,
        clearanceBp: bp,
        discountBp: bp,
        discountSource: "clearance",
      })
    : { ...line, clearanceBp: bp };
}

/** How a product is added to the cart (pharmacy): the level and the default discount. */
export interface AddOptions {
  /** The level to sell in (base units in one); default: the strip if it has one, else its unit. */
  factor?: number;
  /** The default discount for this product, in basis points (0 = none). */
  discountBp?: number;
  /** A note for the line (an alternative: "Napa-র বদলে"); a line with a note is never merged. */
  lineNote?: string;
}

/** A line's share set by the shop's rules or the bill's "% ছাড়" button (see setLineShares). */
export interface LineShare {
  key: string;
  bp: number;
  source: DiscountSource;
}

/**
 * Goods coming back in exchange for what is in the cart (plan §8.7): the return is saved together
 * with the sale, and what it gives back pays toward it, so only the difference changes hands.
 */
export interface CartExchange {
  /** The return as `saleReturn.create` takes it (its id stays the same however often it is sent). */
  ret: {
    id: string;
    saleId: string;
    lines: CommandArgs<"saleReturn.create">["lines"];
    cashBack: number;
    settlement: "cash" | "credit";
    restock: boolean;
    notes: string;
  };
  /** The new sale's id (the saved return names it, so it never changes). */
  newSaleId: string;
  /** The invoice the goods are from. */
  invoiceNo: string;
  /** What the goods are worth toward the new sale (poisha). */
  refund: number;
  /** The return is saved already and only the new sale is still to go (online, after a failure). */
  returned?: true;
  /**
   * The return was sent to the server and no answer came back, so it may be saved (online).
   * Sending it again is safe (same id); taking the exchange off cancels it first.
   */
  sent?: true;
}

/**
 * The exchange's return is saved, or may be (sent, no answer): it must be finished with its sale or
 * cancelled from its strip, so emptying the cart is not offered.
 */
export const exchangeUnderway = (exchange: CartExchange | null | undefined) =>
  !!exchange?.returned || !!exchange?.sent;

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
  /**
   * The prescription captured at the counter (pharmacy: the inline "রোগী / ডাক্তার" field or the
   * Rx sheet), sent with the sale as its `rx` block. Null: none.
   */
  rx?: RxBlock | null;
  /**
   * What the cashier last confirmed in the Rx sheet for this bill (complete-check rxConfirmKey):
   * kept with the cart, so a manager's PIN switch does not ask again. Null: nothing yet.
   */
  rxConfirmed?: string | null;
  /** Goods coming back in exchange (pharmacy). Null: an ordinary sale. */
  exchange?: CartExchange | null;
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
  /**
   * Sets lines' shares exactly as given (already within each line's caps): the shop's default or
   * the customer's own discount as the rules say now, or the bill's "% ছাড়" button.
   */
  setLineShares: (shares: LineShare[]) => void;
  /** The prescription captured for this bill (null: none). */
  setRx: (rx: RxBlock | null) => void;
  /** The cashier confirmed the Rx sheet (complete-check rxConfirmKey). */
  setRxConfirmed: (key: string | null) => void;
  /** Sells the line from this batch (null: first expiry first again). */
  setPin: (key: string, batchId: string | null) => void;
  /**
   * Puts the latest allocations on their lines. A line priced for the first time, or now cheaper,
   * takes the new price at once; a higher price is only noted (`priceUp`) until the cashier agrees
   * (`acceptPrices`). Lines whose allocation did not change are left as they are.
   */
  applyAllocations: (updates: LineAllocUpdate[]) => void;
  /** The cashier agreed to the higher prices ("দাম বদলেছে"). */
  acceptPrices: (keys?: string[]) => void;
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
  /** Goods coming back in exchange for this cart (null: an ordinary sale again). */
  setExchange: (exchange: CartExchange | null) => void;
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
  rx: null,
  rxConfirmed: null,
  exchange: null,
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
  rx: s.rx ?? null,
  rxConfirmed: s.rxConfirmed ?? null,
  exchange: s.exchange ?? null,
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
          const note = (options.lineNote ?? "").trim();
          // Tapping the same product again adds to its line when that line is in the same unit and
          // was not repriced or given a discount of its own (the default discount does not count).
          const same = s.lines.find(
            (l) =>
              l.productId === product.id &&
              l.unit === level.unit &&
              (l.factor ?? 1) === factor &&
              !l.pinnedBatchId &&
              (l.lineNote ?? "") === note &&
              // A line priced from its batches may sit below the product's own price: not repriced
              // by the cashier is what counts.
              (l.trackBatch
                ? l.unitPrice === l.listPrice
                : l.unitPrice === listPrice) &&
              (l.discountBp === undefined
                ? l.discount === 0 && bp === 0
                : // The shop's rules set it (they are applied again after the add).
                  l.discountSource === "customer" ||
                  l.discountSource === "clearance" ||
                  (l.discountSource === "default" && l.discountBp === bp)),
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
            ...(product.trackBatch ? { trackBatch: true as const } : {}),
            ...(note ? { lineNote: note } : {}),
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
              // Its batches are worked out again for the new unit (and priced from them).
              const {
                factor: _old,
                batches: _batches,
                alloc: _alloc,
                priceUp: _up,
                ...rest
              } = l;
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
                  // Never more than the product allows (0 = never discounted), or its clearance.
                  const cap = Math.max(
                    0,
                    l.maxDiscountBp ?? 10_000,
                    l.clearanceBp ?? 0,
                  );
                  const share = Math.min(Math.max(0, Math.round(bp)), cap);
                  return withDiscount({
                    ...l,
                    discountBp: share,
                    discountSource: "manual",
                  });
                }),
              },
        ),
      setLineShares: (shares) =>
        set((s) => {
          if (s.saving || shares.length === 0) return {};
          const byKey = new Map(shares.map((x) => [x.key, x]));
          let changed = false;
          const lines = s.lines.map((l) => {
            const share = byKey.get(l.key);
            if (!share) return l;
            const bp = Math.min(Math.max(0, Math.round(share.bp)), 10_000);
            if (
              (l.discountBp ?? 0) === bp &&
              (l.discountSource ?? "default") === share.source &&
              (l.discountBp !== undefined || bp === 0)
            )
              return l;
            changed = true;
            return withDiscount({
              ...l,
              discountBp: bp,
              discountSource: share.source,
            });
          });
          return changed ? { lines } : {};
        }),
      setRx: (rx) => set((s) => (s.saving ? {} : { rx })),
      setRxConfirmed: (rxConfirmed) =>
        set((s) => (s.saving ? {} : { rxConfirmed })),
      setPin: (key, batchId) =>
        set((s) =>
          s.saving
            ? {}
            : {
                lines: s.lines.map((l) => {
                  if (l.key !== key || !l.trackBatch) return l;
                  // Priced again from the chosen batch (or the shelf) when it is next allocated.
                  const {
                    pinnedBatchId: _pin,
                    batches: _batches,
                    alloc: _alloc,
                    priceUp: _up,
                    ...rest
                  } = l;
                  return batchId ? { ...rest, pinnedBatchId: batchId } : rest;
                }),
              },
        ),
      applyAllocations: (updates) =>
        set((s) => {
          if (s.saving || updates.length === 0) return {};
          const byKey = new Map(updates.map((u) => [u.key, u]));
          let changed = false;
          const lines = s.lines.map((l) => {
            const u = byKey.get(l.key);
            if (!u) return l;
            const next = withClearance(
              withAllocation(l, u.allocation),
              u.clearanceBp ?? 0,
            );
            if (next !== l) changed = true;
            return next;
          });
          return changed ? { lines } : {};
        }),
      acceptPrices: (keys) =>
        set((s) =>
          s.saving
            ? {}
            : {
                lines: s.lines.map((l) => {
                  if (
                    l.priceUp === undefined ||
                    (keys && !keys.includes(l.key))
                  )
                    return l;
                  const { priceUp, ...rest } = l;
                  return withDiscount({
                    ...rest,
                    listPrice: priceUp,
                    unitPrice: priceUp,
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
        // An exchange is settled in cash: its refund leaves the drawer, so the sale pays into it.
        set((s) => (s.saving || s.exchange ? {} : { paymentMethod })),
      setNotes: (notes) => set((s) => (s.saving ? {} : { notes })),
      setExchange: (exchange) =>
        set((s) =>
          s.saving
            ? {}
            : exchange
              ? { exchange, paymentMethod: "cash", keepExtra: false }
              : { exchange: null, tendered: null },
        ),
      clear: () => set((s) => (s.saving ? {} : { ...empty, attempt: null })),

      hold: () => {
        const s = get();
        if (s.saving || (s.lines.length === 0 && !s.exchange)) return;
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
            s.lines.length > 0 || s.exchange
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
            // (One held before exchanges existed has none.)
            exchange: null,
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
 * What pays for the cart: the money handed over (null: exactly the total) and the store credit. In
 * an exchange the goods coming back pay their share like cash, and store credit is left alone.
 */
export function cartPays(
  s: Pick<
    CartContents,
    "tendered" | "customerId" | "useCredit" | "credit" | "exchange"
  >,
): { tendered: number | null; credit: number } {
  if (s.exchange)
    return {
      tendered:
        s.tendered === null
          ? null
          : exchangeTender(s.exchange.refund, 0, s.tendered).tendered,
      credit: 0,
    };
  return {
    tendered: s.tendered,
    credit: s.customerId && s.useCredit ? s.credit : 0,
  };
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
  const pays = cartPays(s);
  return computeTotals(
    lines,
    s.discount,
    pays.tendered ?? Number.MAX_SAFE_INTEGER,
    pays.credit,
    cartRounding(lines, s.discount, rounding, tax.inclusive),
    tax.inclusive,
  );
}
