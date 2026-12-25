import type { BillingStamp } from "@/billing/state";
import type { CommandType, SyncCollection } from "@/commands/definitions";
import type { AllocationPart, BatchStatus } from "@/lib/batches";
import type {
  BannedOverride,
  CatalogStatus,
  MedSystem,
  RxClass,
} from "@/lib/catalog";
import type { BatchClearance } from "@/lib/clearance";
import type { CompanyReturnReason } from "@/lib/company-returns";
import type { PackLevel, PriceRef } from "@/lib/packs";
import type { RxDoctor, RxKind, RxPatient, RxRecordLine } from "@/lib/rx";
import type { ShortListStatus } from "@/lib/short-list";
import type { TpMode } from "@/lib/tp-modes";
import type { UnitCode } from "@/lib/units";
import type { ExpenseCategory } from "@/schemas/expense";
import type { StockMovementType } from "@/schemas/product";
import type { PaymentMethod } from "@/schemas/sale";
import type { WireDoc } from "@/schemas/sync";

/** Fields every synced business record carries (spec §33). */
export interface SyncedBase {
  id: string;
  storeId: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  /** Version as this device currently expects the server to be (includes unsynced local edits). */
  version: number;
  deletedAt?: string | null;
  /** Server sequence of the last server state seen for this record; absent until first synced. */
  syncSeq?: number;
}

export interface Category extends SyncedBase {
  name: string;
  nameBn: string;
  description: string;
  isActive: boolean;
}

export interface Product extends SyncedBase {
  name: string;
  nameBn: string;
  sku: string;
  barcode: string;
  categoryId: string | null;
  unit: UnitCode;
  /** Poisha per 1 unit. */
  purchasePrice: number;
  sellingPrice: number;
  /** Milli-units. Server stock plus movements this device has not synced yet. */
  stock: number;
  lowStockThreshold: number;
  description: string;
  isActive: boolean;
  /** Tax category: "" or absent = the shop's default, "none" = no tax, else a category id. */
  taxId?: string;
  // Pharmacy (all absent on a grocery item: one unit, no MRP, no discount limit). `unit` is the
  // BASE unit, and `purchasePrice` / `sellingPrice` are per base unit.
  /** Bigger levels it is sold in (strip, box), small to big (see src/lib/packs.ts). */
  packs?: PackLevel[];
  /** Printed MRP in poisha for `mrpPer` base units. With an MRP, `sellingPrice` is derived from it. */
  mrp?: number | null;
  mrpPer?: number | null;
  /** What the MRP was until the owner last changed it, and when (kept by the server). */
  previousMrp?: number | null;
  previousMrpPer?: number | null;
  mrpChangedAt?: string | null;
  /** Extra words to find it by: generic name, strength, company. */
  aliases?: string;
  /** The most discount it may get, in basis points: 0 = never discounted; absent/null = no limit. */
  maxDiscountBp?: number | null;
  /** Its stock is kept in batches with an expiry. Absent/false: no batches (every grocery item). */
  trackBatch?: boolean;
  /** "uncounted": its stock has not been entered yet (quick-added or migrated). */
  stockStatus?: "uncounted" | "tracked";
  /**
   * The product that took its place when its base unit changed (`product.rebase`): this one is
   * then hidden (inactive) and keeps its history; old sale lines keep pointing at it.
   */
  replacedBy?: string | null;
  /** Normalized words for the search index. Computed on this device, never synced. */
  searchWords: string[];
  /** Normalised name, so lists sort A-Z the same way on the device and the server. */
  nameKey?: string;
}

/**
 * A batch (lot) of a product: its own batch no., expiry, printed MRP and cost (see
 * src/lib/batches.ts). `qty`, `costTotal` and `costQty` are sums of the stock movements that name
 * the batch (`batchId`), kept up to date as they are written.
 */
export interface Batch extends SyncedBase {
  productId: string;
  /** As printed; may be "". */
  batchNo: string;
  /** Normalised batch no. (batchKey). */
  batchKey: string;
  /** "YYYY-MM-DD"; "9999-12-31" = no expiry printed. */
  expiry: string;
  mfgDate?: string | null;
  /** Printed MRP in poisha for `mrpPer` base units. */
  mrp?: number | null;
  mrpPer?: number | null;
  /** The highest MRP this batch has ever had. */
  mrpMax?: number;
  previousMrp?: number | null;
  previousMrpPer?: number | null;
  mrpChangedAt?: string | null;
  /** The box size it was bought in, when it differs from the product's box. */
  boxBase?: number | null;
  /** Milli base units on hand: Σ qtyDelta of its movements. Can go below zero (offline oversell). */
  qty: number;
  /** Poisha: Σ costDelta of its movements. */
  costTotal: number;
  /** Milli base units: Σ qtyDelta of its movements that carry a costDelta (sales carry none). */
  costQty: number;
  supplierId?: string | null;
  firstPurchaseId?: string | null;
  /** "YYYY-MM-DD" it came in; "1970-01-01" for the old-stock batch a pool was turned into. */
  receivedAt: string;
  status: BatchStatus;
  mergedInto?: string | null;
  quarantineOf?: string | null;
  /** Made by a sale that named a batch the server had not heard of yet; filled in later. */
  stub?: boolean;
  note?: string;
  /**
   * A manager's time-limited clearance discount on near-expiry stock (plan §8.4, Phase 4; set by
   * `batch.update`): cashiers apply it without a PIN (src/lib/clearance.ts). Absent / null: none.
   */
  clearance?: BatchClearance | null;
  /** Written by the server: the clearance before its last change, and when that was (a sale rung up before it still counts as policy). */
  previousClearance?: BatchClearance | null;
  clearanceChangedAt?: string | null;
  /** When it was last set aside by `batch.update` (the inspection list); null: back on the shelf. */
  quarantinedAt?: string | null;
}

/**
 * A medicine's pharmacy details (pharmacy shops only; plan §13.2): which catalog medicine the
 * product is, and what the shop says of it beyond the catalog. One per product, id
 * `${productId}:ph` (src/lib/catalog.ts pharmacyProductId). Display text (generic, company, form)
 * is read live from the catalog by these keys; the text fields hold only a custom medicine's
 * details or the shop's own corrections (named in `overrides`).
 */
export interface PharmacyProduct extends SyncedBase {
  productId: string;
  /** The catalog item; null: not in the catalog (a custom medicine, "তালিকায় নেই"). */
  catalogId: string | null;
  genericIds?: string[];
  companyId?: string;
  formId?: string;
  /** Custom or overridden text. */
  generic?: string;
  strength?: string;
  form?: string;
  company?: string;
  /** The shop's class: only ever stricter than the catalog's (src/lib/catalog.ts rxOverrideAllowed). */
  rxClass?: RxClass;
  coldChain?: boolean;
  system?: MedSystem;
  /** Shelf / rack where it is kept. */
  shelf?: string;
  /** A usual course, in base units (Phase 2 hint). */
  courseQty?: number;
  /** Quick-added by a cashier: a manager should check it. */
  review?: boolean;
  /**
   * A custom medicine (no `catalogId`) someone checked: it leaves the "not in catalog" review list
   * (src/lib/catalog-review.ts). Means nothing once the product is linked.
   */
  customOk?: boolean;
  /** Added by `medicine.quickAdd` (kept after the review; counts toward the daily limit). */
  quickAdd?: boolean;
  /** Which fields the shop changed from the catalog's ("generic", "strength", "rxClass", ...). */
  overrides: string[];
  /** The catalog version the shop last saw this item in (for "updated" badges, Phase 2). */
  catalogSeenV?: number;
  /** The owner's "checked, legal" on a banned medicine, for one catalog version. */
  bannedOk?: BannedOverride | null;
}

// ---------------------------------------------------------------------------------------------
// The medicine catalog on the device (its own Dexie DB, `hishab-med-catalog`; plan §4.4). Rows as
// shipped in the snapshot chunks (src/schemas/catalog.ts), read-only on the device.

export interface CatalogItemRow {
  id: string;
  /** The catalog version that last changed this row. */
  v: number;
  brand: string;
  brandBn?: string;
  companyId: string;
  formId: string;
  /** "500 mg", "12.5 mg + 50 mg", "120 mg/5 ml". */
  strength: string;
  genericIds: string[];
  genericText: string;
  dar: Array<{ no: string; site?: string; flag?: string }>;
  rx: RxClass;
  system: MedSystem;
  coldChain: boolean;
  status: CatalogStatus;
  recallBatchKeys?: string[];
  mergedInto?: string;
  packs: Array<{
    label: string;
    base: string;
    inner?: number;
    outer?: number;
    mrp?: number;
    mrpPer?: number;
    source: "operator" | "store";
    asOf: string;
  }>;
  /** Search tokens (src/lib/catalog-tokens.ts catalogTokens). */
  tok: string[];
}

export interface CatalogGenericRow {
  id: string;
  name: string;
  /** The class the generic gives its medicines (overrides.json), when classified. */
  rx?: RxClass;
  otc?: boolean;
  antibiotic?: boolean;
  schedule?: string;
  tok: string[];
}

export interface CatalogCompanyRow {
  id: string;
  name: string;
  short: string;
  status: "active" | "inactive";
}

export interface CatalogFormRow {
  id: string;
  name: string;
  nameBn: string;
  abbr: string;
  base: UnitCode;
  splittable: boolean;
}

export interface CatalogMetaRow {
  key: string;
  value: unknown;
}

/** One line of the stock ledger. Append-only: stock is the sum of movements, never overwritten. */
export interface StockMovement {
  id: string;
  storeId: string;
  productId: string;
  type: StockMovementType;
  /** Signed change in milli-units. */
  qtyDelta: number;
  note: string;
  refType?: string | null;
  refId?: string | null;
  /** The batch it moved; null or absent: the pool. */
  batchId?: string | null;
  /** Poisha of cost it moved into (+) or out of (−) the batch. Sales carry none. */
  costDelta?: number;
  /** Why (a write-off reason code: "expired", "damaged", ...). */
  reason?: string;
  createdAt: string;
  createdBy: string;
  deviceId: string;
  syncSeq?: number;
}

export interface Customer extends SyncedBase {
  name: string;
  phone: string;
  address: string;
  notes: string;
  /** Poisha this customer owes us (negative: we owe them). Server balance plus unsynced local sales. */
  balance: number;
  /** Normalized words for the search index. Computed on this device, never synced. */
  searchWords: string[];
  /** Normalised name for A-Z sorting. */
  nameKey?: string;
  /**
   * Their own discount in basis points (pharmacy): replaces the shop's default for them, exempt
   * from the cashier cap. Set by an owner or manager. Absent / 0: none.
   */
  discountBp?: number;
}

export interface Sale {
  id: string;
  storeId: string;
  invoiceNo: string;
  customerId: string | null;
  customerName: string;
  /** The buyer's phone at the time of sale, so the sale can be found by it. */
  customerPhone?: string;
  /** Normalised search words (invoice number, buyer). Computed locally, never synced. */
  searchWords?: string[];
  subtotal: number;
  discount: number;
  total: number;
  /** Cash rounding in the total (+ added, − taken off). Absent when there was none. */
  rounding?: number;
  /** The bill's tax, in all and per rate, and whether it was inside the prices. Absent = no tax. */
  tax?: number;
  taxes?: Array<{ name: string; rate: number; base: number; tax: number }>;
  taxInclusive?: boolean;
  /** Paid from the customer's store credit. Absent on older sales (none). */
  creditUsed?: number;
  /** Cash the customer handed over (above `paid` when change was given). Absent on older sales. */
  tendered?: number;
  /** The customer's balance before this sale (owes > 0, advance < 0), for the receipt. Absent on older sales. */
  balanceBefore?: number;
  /** Extra money kept on the customer's account (saved as a payment), for the receipt. */
  toAccount?: number;
  /**
   * What the customer already owed before this sale (জের), printed on the receipt as a reminder.
   * Kept with the sale so a reprint shows the same. Absent on older sales and when nothing was owed.
   */
  previousDue?: number;
  /** Only in lists: what was taken back from this sale by returns. Never stored. */
  returnedTotal?: number;
  paid: number;
  due: number;
  paymentMethod: PaymentMethod;
  notes: string;
  status: "active" | "voided";
  itemCount: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  voidedAt?: string | null;
  voidReason?: string;
  voidedBy?: string | null;
  deletedAt?: string | null;
  syncSeq?: number;
  /** What the server noticed about it when it arrived (expiredBatch, staleMrp, ...). */
  flags?: string[];
  /** Set by the server when the sale captured a prescription (its `${id}:rx` record exists). */
  hasRx?: boolean;
  /** An exchange (plan §8.7): the customer return made together with this sale. */
  exchangeOf?: string | null;
}

/** A sale line, copied at sale time so the receipt never changes when a product is edited. */
export interface SaleItem {
  id: string;
  saleId: string;
  productId: string;
  productName: string;
  productNameBn: string;
  /** The unit the line was sold in (the product's own, or a pack level such as "strip"). */
  unit: UnitCode;
  /** Milli-units of `unit`. */
  qty: number;
  /** Base units in one of `unit`; stock moved by qty × factor. Absent = 1 (every older line). */
  factor?: number;
  /** The MRP the line was priced from (pharmacy). */
  priceRef?: PriceRef;
  /** The batches (and pool) its base units came from. Absent: no batches (every grocery line). */
  batches?: AllocationPart[];
  /** Prices and cost per 1 of `unit`. */
  listPrice: number;
  unitPrice: number;
  unitCost: number;
  discount: number;
  lineTotal: number;
  /** Tax on this line (hundredths of a percent) and its category name. Absent = no tax. */
  taxRate?: number;
  taxName?: string;
  /**
   * A pharmacy line's register snapshot: the prescription class and the generic at the time of
   * sale, so later catalog changes never rewrite history (plan §4.7).
   */
  ph?: SaleLinePh;
  /** A note printed under the line ("Napa-র বদলে": added in place of another medicine). */
  lineNote?: string;
  /** The batch clearance share (bp) its discount carries: policy, not the cashier's (Phase 4). */
  clearanceBp?: number;
  createdAt: string;
}

/** What a pharmacy sale line remembers of the medicine (rx class and generic text). */
export interface SaleLinePh {
  rx: string;
  gen: string;
}

/**
 * The prescription a sale captured (pharmacy, plan §8.5, N14): written by `sale.create` when it
 * carries an `rx` block, id `${saleId}:rx` (src/lib/rx.ts rxRecordOf), removed with it on undo. A
 * device whose person may not see patients (src/lib/rx.ts RX_PATIENT_PERMISSION) holds it with the
 * patient stripped (`patientHidden`). Serials are worked out when printed, never stored.
 */
export interface RxRecord {
  id: string;
  storeId: string;
  saleId: string;
  invoiceNo: string;
  kinds: RxKind[];
  patient: RxPatient;
  doctor: RxDoctor;
  rxDate?: string;
  rxRef?: string;
  /** The reuse key (a hash, src/lib/rx.ts rxKeyOf). */
  rxKey?: string;
  noRxReason?: string | null;
  repeat?: boolean;
  lines: RxRecordLine[];
  /** What the server noticed (rxReused, narcotic). */
  flags?: string[];
  /** Its sale was cancelled: the prescription is released (kept for the registers). */
  voided?: boolean;
  /** The patient was left out for this device's person. */
  patientHidden?: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt?: string;
  deviceId?: string;
  version: number;
  syncSeq?: number;
}

/** Money owed between the store and a customer or supplier. Balance = sum of entries. Append-only. */
export interface LedgerEntry {
  id: string;
  storeId: string;
  partyType: "customer" | "supplier";
  partyId: string;
  /** Poisha. Positive: they owe us more. Negative: they paid / we owe them. */
  amountDelta: number;
  refType: string;
  refId: string;
  note: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq?: number;
}

export interface Supplier extends SyncedBase {
  name: string;
  phone: string;
  email: string;
  address: string;
  contactPerson: string;
  notes: string;
  /** Poisha we owe this supplier (negative: they owe us). */
  balance: number;
  searchWords: string[];
  /** Normalised name for A-Z sorting. */
  nameKey?: string;
  // Pharmacy purchasing (plan §7.3, §13.2). Absent on every grocery supplier.
  /** The TP cell's mode, remembered for this supplier (src/lib/tp-modes.ts). */
  tpMode?: TpMode;
  /** Default VAT on TP, basis points. */
  vatBp?: number;
  /** Default commission off MRP, basis points. */
  commissionBp?: number;
  /** The manufacturers (catalog company ids) this supplier brings. */
  companyIds?: string[];
}

export interface Purchase {
  id: string;
  storeId: string;
  /** Our own number for the purchase, e.g. P-A-2610-0001. */
  purchaseNo: string;
  /** The supplier's invoice number, if any. */
  invoiceRef: string;
  supplierId: string | null;
  supplierName: string;
  /** Normalised search words. Computed locally, never synced. */
  searchWords?: string[];
  /** Day the goods arrived, yyyy-mm-dd. */
  date: string;
  subtotal: number;
  discount: number;
  total: number;
  paid: number;
  due: number;
  paymentMethod: PaymentMethod;
  notes: string;
  itemCount: number;
  /** Missing means active (purchases made before cancelling existed). */
  status?: "active" | "voided";
  voidedAt?: string;
  voidReason?: string;
  voidedBy?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  deletedAt?: string | null;
  syncSeq?: number;
  /** Pools turned into old-stock batches by this purchase (pharmacy). */
  poolToBatch?: Array<{
    productId: string;
    batchId: string;
    mrp: number;
    mrpPer: number;
  }>;
  /** Poisha on the invoice beyond the lines (VAT, transport), inside `total`. Absent = 0. */
  extraCost?: number;
  /** The day the supplier expects to be paid, "YYYY-MM-DD". Absent / null: none. */
  dueDate?: string | null;
  /** Cross-product bonus lines took a share of their paid line's cost. */
  moveBonusValue?: boolean;
  /**
   * A replacement purchase (plan §9.3): goods a company gave instead of money for the company return
   * with this id, made by settlement `${settleId}` (this purchase is `${settleId}:pu`). Its lines are
   * free goods at their share of the claim; nothing is owed for it.
   */
  replacementFor?: string | null;
}

export interface PurchaseItem {
  id: string;
  purchaseId: string;
  productId: string;
  productName: string;
  productNameBn: string;
  unit: UnitCode;
  /** Milli units of `unit` paid for. */
  qty: number;
  unitCost: number;
  discount: number;
  lineTotal: number;
  /** Base units in one of `unit`. Absent = 1 (every older line). */
  factor?: number;
  /** Milli units of `unit` that came free. */
  freeQty?: number;
  /** The batch it came into, and what the invoice said of it (pharmacy). */
  batchId?: string | null;
  batchNo?: string;
  expiry?: string | null;
  mfgDate?: string | null;
  mrp?: number;
  mrpPer?: number;
  boxBase?: number;
  /** Its share of the purchase's cost after all discounts (poisha): what it added to the batch. */
  landed?: number;
  /** What the server noticed (mrpMismatch, expiryMismatch). */
  flags?: string[];
  /** A cross-product bonus: the index (in the purchase) of the paid line it came free with. */
  bonusForLine?: number | null;
  createdAt: string;
}

/**
 * A row of "ঘাটতি খাতা" (the short list, pharmacy, plan §7.6): something a customer asked for that
 * the shop did not have. `advance` is a customer deposit (payment `${id}:adv`), used by the sale
 * that sells the item to them (`advanceSaleId`).
 */
export interface ShortListItem {
  id: string;
  storeId: string;
  productId?: string | null;
  catalogId?: string | null;
  /** What was asked for (the product's or catalog item's name, or free text). */
  name: string;
  qtyText: string;
  /** Milli base units wanted, when known. */
  qtyBase?: number | null;
  customerId?: string | null;
  customerPhone?: string;
  /** Poisha paid ahead; 0 / absent: none. */
  advance?: number;
  advanceSaleId?: string | null;
  status: ShortListStatus;
  /** The manufacturer (catalog company id), for today's order. */
  companyId?: string | null;
  note?: string;
  /** The purchase that closed it, when one did. */
  closedBy?: string | null;
  closedAt?: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  deviceId?: string;
  version: number;
  deletedAt?: string | null;
  syncSeq?: number;
}

/** Money received from a customer or paid to a supplier. */
export interface Payment {
  id: string;
  storeId: string;
  partyType: "customer" | "supplier";
  partyId: string;
  partyName: string;
  amount: number;
  method: PaymentMethod;
  note: string;
  /** Absent on older records: they are active. */
  status?: "active" | "voided";
  voidReason?: string;
  voidedAt?: string;
  voidedBy?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq?: number;
}

export interface Expense {
  id: string;
  storeId: string;
  category: ExpenseCategory;
  amount: number;
  description: string;
  date: string;
  method: PaymentMethod;
  notes: string;
  status: "active" | "voided";
  voidReason?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq?: number;
}

/** The cash in the drawer at the start of a day. Only ever added to: see src/schemas/cash-drawer.ts. */
export interface CashDrawerEntry {
  id: string;
  storeId: string;
  /** The shop's day, yyyy-mm-dd. */
  day: string;
  /** Poisha. */
  amount: number;
  /** The first entry of a day is the opening; later ones are the owner's corrections. */
  kind: "open" | "correct";
  note: string;
  /** Who set it, for the day's log. */
  byName: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq?: number;
}

export interface ReturnLine {
  itemIndex: number;
  productId: string;
  productName: string;
  productNameBn: string;
  /** The unit it came back in (any level of the product). */
  unit: UnitCode;
  /** Milli-units of `unit`. */
  qty: number;
  /** Base units in one of `unit`. Absent on older returns: the sold line's factor. */
  factor?: number;
  /** Milli base units that came back. Absent on older returns: qty × the sold line's factor. */
  qtyBase?: number;
  /** Refund per unit (the sale price, or for purchases the cost). */
  unitAmount: number;
  /** What went back for this whole line, after discounts (a sale return; a purchase return's value). */
  amount?: number;
  /** A sale return: which batches (null: the pool) each part went back to, milli base units. */
  batches?: Array<{ batchId: string | null; qty: number }>;
  /** A purchase return: the batch it left. */
  batchId?: string | null;
  /** Put back into stock; absent: the return's own `restock`. */
  restock?: boolean;
  /** Why it was not put back. */
  discardReason?: string;
  /** A company return: why it goes back (plan §9.3). */
  reason?: CompanyReturnReason;
}

/** A return keeps the original invoice untouched; it is its own record. */
export interface ReturnDoc {
  id: string;
  storeId: string;
  kind: "sale" | "purchase";
  returnNo: string;
  /**
   * The sale or purchase being returned against; "" for a return without one (an invoice-less sale
   * return, a company return made from the builder).
   */
  refId: string;
  refNo: string;
  partyId: string | null;
  partyName: string;
  lines: ReturnLine[];
  total: number;
  /** Handed over in cash (a sale return) or received in cash from the supplier (a purchase return). */
  cashBack?: number;
  /** Taken off what the customer owes (or what the shop owes the supplier), or kept as their credit. */
  credited?: number;
  /**
   * "credit" when any of it was credited; kept for older devices. "later": a company return whose
   * money comes with its settlements (`ReturnSettlementDoc`); it moved none when it was made.
   */
  settlement: "cash" | "credit" | "later";
  restock: boolean;
  notes: string;
  // Phase 4 (plan §9.1, §9.3). All absent on every older return and every grocery one.
  /** A company return: the rep who collected it and the slip they gave. */
  repName?: string;
  slipNo?: string;
  /** A company return: the manufacturer it was grouped under (catalog company id). */
  companyId?: string | null;
  companyName?: string;
  /** A sale return without an invoice (bought elsewhere): never restocked, audited. */
  noInvoice?: boolean;
  /** An exchange: the new sale made together with this return. */
  exchangeSaleId?: string | null;
  /** Missing means active (returns made before cancelling existed). */
  status?: "active" | "voided";
  voidedAt?: string;
  voidReason?: string;
  voidedBy?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq?: number;
}

/**
 * A settlement of a company return made with settlement "later" (`purchaseReturn.settle`, plan
 * §9.3): stored in the `returns` collection beside the returns, told apart by `kind: "settlement"`
 * (also `type: "settlement"`), `refId` = the return it settles. Create-only; cancelled only by
 * `purchaseReturn.settleVoid` (status "voided"). It writes ledger `${id}:l` (credited) and, for
 * replacement goods, purchase `${id}:pu`. Shaped like a return so the cash drawer reads it the same
 * way: `cashBack` is money IN (in `method`), `total` = all it settled.
 * Readers of `returns` must skip it where they mean returns (src/lib/company-returns.ts
 * isSettlementDoc).
 */
export interface ReturnSettlementDoc {
  id: string;
  storeId: string;
  kind: "settlement";
  type: "settlement";
  /** The return it settles (also `refId`). */
  returnId: string;
  refId: string;
  /** The return's number, for lists. */
  refNo: string;
  /** The return's supplier, and their name. */
  partyId: string | null;
  partyName: string;
  credited: number;
  cashBack: number;
  /** How the cash came (payment method code). */
  method: string;
  writeOff: number;
  /** The claim value the replacement goods settled (0: none). */
  replacementValue: number;
  /** `${id}:pu` when it brought replacement goods; null otherwise. */
  replacementPurchaseId: string | null;
  /** credited + cashBack + writeOff + replacementValue. */
  total: number;
  /** Always empty: a settlement moves no goods of its own (the replacement purchase does). */
  lines: ReturnLine[];
  /** "credit" when any was credited, else "cash" (as on a return, for older readers). */
  settlement: "cash" | "credit";
  restock: false;
  notes: string;
  status?: "active" | "voided";
  voidedAt?: string;
  voidReason?: string;
  voidedBy?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq?: number;
}

/**
 * A person who can work on this device. Copied from the server so the "who is working?" screen and
 * PIN check work offline. The wrong-PIN counters are local to this device.
 */
export interface LocalUser {
  userId: string;
  name: string;
  username: string;
  role: "owner" | "manager" | "cashier";
  isActive: boolean;
  /** Has a PIN. The hash itself is held only where the server allows (an owner's or manager's: where they signed in). */
  hasPin?: boolean;
  pinSalt?: string;
  pinHash?: string;
  failedPins: number;
  lastFailedAt: number;
}

/** Work in progress that must survive a reload (the cart). Never synced. */
export interface Draft {
  key: string;
  value: unknown;
}

export interface Setting extends Omit<SyncedBase, "createdBy"> {
  /** Same as `id`: settings are keyed by their name. */
  key: string;
  value: unknown;
  updatedBy?: string;
}

export type OutboxStatus =
  | "pending"
  | "syncing"
  | "synced"
  | "failed"
  | "conflict";

/** One queued business action waiting to reach the server (spec §24 `syncQueue`). */
export interface OutboxOp {
  /** Auto-increment: strict creation order, even for operations created in the same millisecond. */
  seq?: number;
  operationId: string;
  type: CommandType;
  collection: SyncCollection;
  /** Primary record the operation is about. */
  entityId: string;
  /** Every record it changes (indexed, so unsynced operations can be replayed per record). */
  entityIds: string[];
  schemaVersion: number;
  payload: unknown;
  actorUserId: string;
  deviceId: string;
  createdAt: string;
  /** Signature made with the actor's PIN key: proves the actor made it (see src/auth/op-proof.ts). */
  proof?: string;
  status: OutboxStatus;
  attempts: number;
  /** Epoch ms before which this operation will not be retried (backoff). */
  nextAttemptAt: number;
  lastError?: string;
  /** The server's version of the record, for conflicts and rejections. */
  serverDoc?: WireDoc;
  syncedAt?: number;
}

export interface MetaRow {
  key: string;
  value: unknown;
}

export interface MetaValues {
  deviceId: string;
  deviceCode: string;
  storeId: string;
  /** Last server sequence this device has fully applied. */
  cursor: number;
  lastSyncAt: number;
  /**
   * When this device last finished a download of the shop's changes (epoch ms, its own clock): a
   * stock count needs one less than 2 minutes old (src/lib/stock-count.ts countBlock).
   */
  lastPullAt: number;
  lastAttemptAt: number;
  /** serverTime − deviceTime in ms; large values mean the device clock is wrong. */
  clockOffsetMs: number;
  /** Per device, per month: the last invoice sequence number used ("2610" → 42). */
  invoiceSeq: Record<string, number>;
  /** When old, already-sent operations were last cleared out. */
  lastPruneAt: number;
  /** The last automatic SKU number this device issued (A0042 → 42). */
  skuSeq: number;
  /** How this device gets its data: "online" (ask the server) or "offline" (a full copy on the device). */
  dataMode: "online" | "offline";
  /** The shop's billing as the server last said (see src/billing/client.ts). */
  billing: BillingStamp;
  /** The latest server time this device has seen (turning its clock back does not undo a lock). */
  billingClockHwm: number;
  /**
   * Some prescriptions on this device are kept without their patient (src/db/local/rx-patients.ts):
   * someone who may see patients fetches them again when online.
   */
  rxPatientsHidden: boolean;
}
