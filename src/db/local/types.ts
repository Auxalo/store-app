import type { BillingStamp } from "@/billing/state";
import type { CommandType, SyncCollection } from "@/commands/definitions";
import type { PackLevel, PriceRef } from "@/lib/packs";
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
  /** Normalized words for the search index. Computed on this device, never synced. */
  searchWords: string[];
  /** Normalised name, so lists sort A-Z the same way on the device and the server. */
  nameKey?: string;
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
  /** Prices and cost per 1 of `unit`. */
  listPrice: number;
  unitPrice: number;
  unitCost: number;
  discount: number;
  lineTotal: number;
  /** Tax on this line (hundredths of a percent) and its category name. Absent = no tax. */
  taxRate?: number;
  taxName?: string;
  createdAt: string;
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
}

export interface PurchaseItem {
  id: string;
  purchaseId: string;
  productId: string;
  productName: string;
  productNameBn: string;
  unit: UnitCode;
  qty: number;
  unitCost: number;
  discount: number;
  lineTotal: number;
  createdAt: string;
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
  /** What went back for this whole line, after discounts (a sale return). */
  amount?: number;
}

/** A return keeps the original invoice untouched; it is its own record. */
export interface ReturnDoc {
  id: string;
  storeId: string;
  kind: "sale" | "purchase";
  returnNo: string;
  /** The sale or purchase being returned against. */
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
  /** "credit" when any of it was credited; kept for older devices. */
  settlement: "cash" | "credit";
  restock: boolean;
  notes: string;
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
}
