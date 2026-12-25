import type * as z from "zod";
import type { Permission } from "@/auth/permissions";
import { pharmacyProductId } from "@/lib/catalog";
import { settlementIds } from "@/lib/company-returns";
import { methodSettingKey } from "@/lib/payment-methods";
import { rxRecordId } from "@/lib/rx";
import { shortListAdvanceId } from "@/lib/short-list";
import { unitSettingKey } from "@/lib/units";
import {
  batchMergeInput,
  batchMergePayload,
  batchTransferInput,
  batchTransferPayload,
  batchUpdateInput,
  batchUpdatePayload,
  stockCountInput,
  stockCountPayload,
  stockOpeningInput,
  stockOpeningPayload,
} from "@/schemas/batch";
import { drawerSetInput, drawerSetPayload } from "@/schemas/cash-drawer";
import {
  categoryCreateInput,
  categoryCreatePayload,
  categoryDeleteInput,
  categoryDeletePayload,
  categoryUpdateInput,
  categoryUpdatePayload,
} from "@/schemas/category";
import {
  customerCreateInput,
  customerCreatePayload,
  customerDeleteInput,
  customerDeletePayload,
  customerUpdateInput,
  customerUpdatePayload,
} from "@/schemas/customer";
import {
  expenseCreateInput,
  expenseCreatePayload,
  expenseVoidInput,
  expenseVoidPayload,
} from "@/schemas/expense";
import {
  medicineCreateInput,
  medicineCreatePayload,
  medicineQuickAddInput,
  medicineQuickAddPayload,
  medicineUpdateInput,
  medicineUpdatePayload,
  productRebaseInput,
  productRebasePayload,
} from "@/schemas/medicine";
import { openingBalanceInput, openingBalancePayload } from "@/schemas/opening";
import {
  paymentInput,
  paymentPayload,
  paymentVoidInput,
  paymentVoidPayload,
} from "@/schemas/payment";
import {
  paymentMethodSaveInput,
  paymentMethodSavePayload,
} from "@/schemas/payment-method";
import {
  productCreateInput,
  productCreatePayload,
  productDeleteInput,
  productDeletePayload,
  productUpdateInput,
  productUpdatePayload,
  stockAdjustInput,
  stockAdjustPayload,
} from "@/schemas/product";
import {
  purchaseCreateInput,
  purchaseCreatePayload,
  purchaseVoidInput,
  purchaseVoidPayload,
} from "@/schemas/purchase";
import {
  purchaseReturnInput,
  purchaseReturnPayload,
  purchaseReturnSettleInput,
  purchaseReturnSettlePayload,
  purchaseReturnSettleVoidInput,
  purchaseReturnSettleVoidPayload,
  returnVoidInput,
  returnVoidPayload,
  saleReturnInput,
  saleReturnPayload,
} from "@/schemas/return";
import {
  saleCreateInput,
  saleCreatePayload,
  saleVoidInput,
  saleVoidPayload,
} from "@/schemas/sale";
import { settingSetInput, settingSetPayload } from "@/schemas/setting";
import {
  shortListAddInput,
  shortListAddPayload,
  shortListCloseInput,
  shortListClosePayload,
  shortListUpdateInput,
  shortListUpdatePayload,
} from "@/schemas/short-list";
import {
  supplierCreateInput,
  supplierCreatePayload,
  supplierDeleteInput,
  supplierDeletePayload,
  supplierUpdateInput,
  supplierUpdatePayload,
} from "@/schemas/supplier";
import { unitSaveInput, unitSavePayload } from "@/schemas/unit";

/**
 * Bump when a payload shape changes incompatibly; the server rejects versions it cannot read.
 * 2: sale lines carry `factor` and `priceRef`, return lines `factor` and `qtyBase` (pack levels).
 * Every version-1 payload still reads as factor 1. Deploy the server before the app.
 */
export const OP_SCHEMA_VERSION = 2;

/** Collections that sync both ways. Each has a Dexie table and a Mongo collection of the same name. */
export const SYNC_COLLECTIONS = [
  "categories",
  "settings",
  "products",
  "stockMovements",
  "customers",
  "sales",
  "ledgerEntries",
  "suppliers",
  "purchases",
  "payments",
  "expenses",
  "returns",
  "cashDrawer",
  // Batches (lots with an expiry). Pulled only by shops that have any (stores.usesBatches).
  "batches",
  // A medicine's pharmacy details (`${productId}:ph`). Pulled only by shops that have any
  // (stores.hasPharmacyData), so a grocery pull asks nothing more.
  "pharmacyProducts",
  // Prescriptions captured with sales (`${saleId}:rx`, written inside `sale.create`). Pulled only
  // by shops that have any; a person who may not see patients gets them stripped (src/lib/rx.ts).
  "rxRecords",
  // The short list ("ঘাটতি খাতা"). Pulled only by shops that have any pharmacy data
  // (stores.hasPharmacyData), like the other pharmacy collections.
  "shortList",
] as const;
export type SyncCollection = (typeof SYNC_COLLECTIONS)[number];

/** Every batch id an operation names (null: the pool, which is no record). */
const batchIds = (
  ...lists: Array<
    ReadonlyArray<{ batchId?: string | null } | undefined> | undefined
  >
): string[] => {
  const ids = new Set<string>();
  for (const list of lists)
    for (const item of list ?? []) if (item?.batchId) ids.add(item.batchId);
  return [...ids];
};

interface CommandDef {
  /** The collection of the record this command is "about" (used to clean up a rejected create). */
  collection: SyncCollection;
  permission: Permission;
  /** What the UI passes to runCommand. */
  input: z.ZodType;
  /** What is queued and sent; the local handler may add fields such as baseVersion. */
  payload: z.ZodType;
  /**
   * Every record the operation changes, primary one first. Used to re-apply unsynced operations
   * on top of server data (so a pull never makes a pending change disappear).
   */
  entityIds: (payload: never) => string[];
}

/**
 * Single source of truth for every command: its schemas and required permission.
 * `src/commands/local` (Dexie) and `src/server/commands` (Mongo) each implement every key.
 */
export const COMMANDS = {
  "category.create": {
    collection: "categories",
    permission: "product.create",
    input: categoryCreateInput,
    payload: categoryCreatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "category.update": {
    collection: "categories",
    permission: "product.edit",
    input: categoryUpdateInput,
    payload: categoryUpdatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "category.delete": {
    collection: "categories",
    permission: "product.edit",
    input: categoryDeleteInput,
    payload: categoryDeletePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "product.create": {
    collection: "products",
    permission: "product.create",
    input: productCreateInput,
    payload: productCreatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "product.update": {
    collection: "products",
    permission: "product.edit",
    input: productUpdateInput,
    payload: productUpdatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "product.delete": {
    collection: "products",
    permission: "product.edit",
    input: productDeleteInput,
    payload: productDeletePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  // A medicine (pharmacy): the core product and its `${id}:ph` record in one operation, with an
  // optional opening batch (movement `${id}:m0`).
  "medicine.create": {
    collection: "products",
    permission: "product.create",
    input: medicineCreateInput,
    payload: medicineCreatePayload,
    entityIds: (p: {
      product: { id: string };
      opening?: { batchId: string };
    }) => [
      p.product.id,
      pharmacyProductId(p.product.id),
      ...batchIds([p.opening]),
    ],
  },
  // A medicine's product and/or pharmacy fields (creates the `:ph` record when linking a product).
  // Setting `pharmacy.bannedOk` is the owner's (settings.manage; checked by the handlers).
  "medicine.update": {
    collection: "products",
    permission: "product.edit",
    input: medicineUpdateInput,
    payload: medicineUpdatePayload,
    entityIds: (p: { id: string }) => [p.id, pharmacyProductId(p.id)],
  },
  // A cashier adds a catalog medicine at the counter (review: true, stock uncounted). The server
  // allows 50 a day per person.
  "medicine.quickAdd": {
    collection: "products",
    permission: "sale.create",
    input: medicineQuickAddInput,
    payload: medicineQuickAddPayload,
    entityIds: (p: { id: string; opening?: { batchId: string } }) => [
      p.id,
      pharmacyProductId(p.id),
      ...batchIds([p.opening]),
    ],
  },
  // A product's base unit changes: a new product takes its stock × factor (`${id}:out` on the old
  // one, `${id}:in` on the new one); the old one gets `replacedBy` and is hidden.
  "product.rebase": {
    collection: "products",
    permission: "product.edit",
    input: productRebaseInput,
    payload: productRebasePayload,
    entityIds: (p: {
      id: string;
      fromId: string;
      newProduct: { id: string };
      pharmacy?: unknown;
    }) => [
      p.id,
      p.fromId,
      p.newProduct.id,
      ...(p.pharmacy ? [pharmacyProductId(p.newProduct.id)] : []),
    ],
  },
  // A stock change by hand, on the pool or on one batch (a newer one names its own id: its movement
  // is `${id}:m0`, and that id leads so that undoing it finds the movement).
  "stock.adjust": {
    collection: "products",
    permission: "stock.adjust",
    input: stockAdjustInput,
    payload: stockAdjustPayload,
    entityIds: (p: {
      id?: string;
      productId: string;
      batchId?: string | null;
    }) => [
      ...(p.id ? [p.id] : []),
      p.productId,
      ...(p.batchId ? [p.batchId] : []),
    ],
  },
  // What is on the shelf when the shop starts: movements `${id}:m${i}` into batches (or the pool).
  "stock.opening": {
    collection: "products",
    permission: "product.create",
    input: stockOpeningInput,
    payload: stockOpeningPayload,
    entityIds: (p: {
      id: string;
      lines: Array<{ productId: string; batchId?: string | null }>;
    }) => [
      p.id,
      ...new Set(p.lines.map((l) => l.productId)),
      ...batchIds(p.lines),
    ],
  },
  // The full batch-wise count (plan §9.5, Phase 4): only the difference from what the records said
  // at `asOfSyncSeq` (movements `${id}:m${i}`, refType "count"), so sales another device pushes
  // meanwhile keep their effect. Online only (checked by the screen and online prepare).
  "stock.count": {
    collection: "products",
    permission: "stock.adjust",
    input: stockCountInput,
    payload: stockCountPayload,
    entityIds: (p: {
      id: string;
      lines: Array<{ productId: string; batchId: string | null }>;
      mergedInto?: Record<string, string>;
    }) => [
      p.id,
      ...new Set(p.lines.map((l) => l.productId)),
      ...batchIds([
        ...p.lines,
        ...Object.values(p.mergedInto ?? {}).map((batchId) => ({ batchId })),
      ]),
    ],
  },
  // A batch's status, note, MRP, mfg date or clearance discount (an MRP raise is the owner's;
  // checked by the handlers).
  "batch.update": {
    collection: "batches",
    permission: "stock.adjust",
    input: batchUpdateInput,
    payload: batchUpdatePayload,
    entityIds: (p: { batchId: string }) => [p.batchId],
  },
  // Stock and its cost from one batch (or the pool) to another: `${id}:out` and `${id}:in`.
  // Extending an expiry this way is the owner's (checked by the handlers).
  "batch.transfer": {
    collection: "batches",
    permission: "stock.adjust",
    input: batchTransferInput,
    payload: batchTransferPayload,
    entityIds: (p: {
      id: string;
      productId: string;
      fromBatchId: string | null;
      toBatchId: string | null;
    }) => [
      p.id,
      p.productId,
      ...batchIds([{ batchId: p.fromBatchId }, { batchId: p.toBatchId }]),
    ],
  },
  // A whole batch into another (a typo'd batch no. or expiry): the source ends "merged".
  "batch.merge": {
    collection: "batches",
    permission: "stock.adjust",
    input: batchMergeInput,
    payload: batchMergePayload,
    entityIds: (p: {
      id: string;
      productId: string;
      fromBatchId: string;
      toBatchId: string;
    }) => [p.id, p.productId, p.fromBatchId, p.toBatchId],
  },
  "customer.create": {
    collection: "customers",
    permission: "sale.create",
    input: customerCreateInput,
    payload: customerCreatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "customer.update": {
    collection: "customers",
    permission: "sale.create",
    input: customerUpdateInput,
    payload: customerUpdatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "customer.delete": {
    collection: "customers",
    permission: "product.edit",
    input: customerDeleteInput,
    payload: customerDeletePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "sale.create": {
    collection: "sales",
    permission: "sale.create",
    input: saleCreateInput,
    payload: saleCreatePayload,
    // The sale, every product whose stock it moves, the customer who may owe the balance, every
    // batch its lines are taken from, and its prescription record when it captured one.
    entityIds: (p: {
      id: string;
      customerId: string | null;
      lines: Array<{
        productId: string;
        batches?: Array<{ batchId: string | null }>;
      }>;
      rx?: unknown;
    }) => [
      p.id,
      ...new Set(p.lines.map((l) => l.productId)),
      ...(p.customerId ? [p.customerId] : []),
      ...batchIds(...p.lines.map((l) => l.batches)),
      ...(p.rx ? [rxRecordId(p.id)] : []),
    ],
  },
  "sale.void": {
    collection: "sales",
    permission: "sale.void",
    input: saleVoidInput,
    payload: saleVoidPayload,
    entityIds: (p: {
      saleId: string;
      customerId: string | null;
      voidPayment?: boolean;
      lines: Array<{ productId: string; batchId?: string | null }>;
    }) => [
      p.saleId,
      ...new Set(p.lines.map((l) => l.productId)),
      ...(p.customerId ? [p.customerId] : []),
      ...(p.voidPayment ? [`${p.saleId}:p`] : []),
      ...batchIds(p.lines),
    ],
  },
  "supplier.create": {
    collection: "suppliers",
    permission: "purchase.manage",
    input: supplierCreateInput,
    payload: supplierCreatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "supplier.update": {
    collection: "suppliers",
    permission: "purchase.manage",
    input: supplierUpdateInput,
    payload: supplierUpdatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "supplier.delete": {
    collection: "suppliers",
    permission: "purchase.manage",
    input: supplierDeleteInput,
    payload: supplierDeletePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "purchase.create": {
    collection: "purchases",
    permission: "purchase.manage",
    input: purchaseCreateInput,
    payload: purchaseCreatePayload,
    entityIds: (p: {
      id: string;
      supplierId: string | null;
      lines: Array<{ productId: string; batchId?: string | null }>;
      poolToBatch?: Array<{ batchId: string }>;
    }) => [
      p.id,
      ...new Set(p.lines.map((l) => l.productId)),
      ...(p.supplierId ? [p.supplierId] : []),
      ...batchIds(p.poolToBatch, p.lines),
    ],
  },
  // A purchase entered by mistake: goods out, supplier's account back, its payments cancelled.
  "purchase.void": {
    collection: "purchases",
    permission: "purchase.manage",
    input: purchaseVoidInput,
    payload: purchaseVoidPayload,
    entityIds: (p: {
      purchaseId: string;
      supplierId?: string | null;
      lines: Array<{ productId: string; batchId?: string | null }>;
    }) => [
      p.purchaseId,
      ...new Set(p.lines.map((l) => l.productId)),
      ...(p.supplierId ? [p.supplierId] : []),
      `${p.purchaseId}:p`,
      ...batchIds(p.lines),
    ],
  },
  // Money in from a customer (a due being collected) and money out to a supplier.
  "payment.collect": {
    collection: "payments",
    permission: "sale.create",
    input: paymentInput,
    payload: paymentPayload,
    entityIds: (p: { id: string; partyId: string }) => [p.id, p.partyId],
  },
  "payment.pay": {
    collection: "payments",
    permission: "purchase.manage",
    input: paymentInput,
    payload: paymentPayload,
    entityIds: (p: { id: string; partyId: string }) => [p.id, p.partyId],
  },
  // Cancels a payment (either direction): it stays on record and the balance goes back. Owner and manager only.
  "payment.void": {
    collection: "payments",
    permission: "sale.void",
    input: paymentVoidInput,
    payload: paymentVoidPayload,
    entityIds: (p: { id: string; partyId?: string }) => [
      p.id,
      ...(p.partyId ? [p.partyId] : []),
    ],
  },
  // A balance a customer or supplier already had before using the app (owner and manager only).
  "party.openingBalance": {
    collection: "ledgerEntries",
    permission: "opening.manage",
    input: openingBalanceInput,
    payload: openingBalancePayload,
    entityIds: (p: { id: string; partyId: string }) => [p.id, p.partyId],
  },
  // The cash in the drawer at the start of the day (owner and manager; only the owner corrects).
  "drawer.set": {
    collection: "cashDrawer",
    permission: "drawer.open",
    input: drawerSetInput,
    payload: drawerSetPayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "expense.create": {
    collection: "expenses",
    permission: "expense.manage",
    input: expenseCreateInput,
    payload: expenseCreatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "expense.void": {
    collection: "expenses",
    permission: "expense.manage",
    input: expenseVoidInput,
    payload: expenseVoidPayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  "saleReturn.create": {
    collection: "returns",
    permission: "sale.void",
    input: saleReturnInput,
    payload: saleReturnPayload,
    entityIds: (p: {
      id: string;
      customerId: string | null;
      lines: Array<{
        productId: string;
        batches?: Array<{ batchId: string | null }>;
      }>;
    }) => [
      p.id,
      ...new Set(p.lines.map((l) => l.productId)),
      ...(p.customerId ? [p.customerId] : []),
      ...batchIds(...p.lines.map((l) => l.batches)),
    ],
  },
  "purchaseReturn.create": {
    collection: "returns",
    permission: "purchase.manage",
    input: purchaseReturnInput,
    payload: purchaseReturnPayload,
    entityIds: (p: {
      id: string;
      supplierId: string | null;
      lines: Array<{ productId: string; batchId?: string | null }>;
    }) => [
      p.id,
      ...new Set(p.lines.map((l) => l.productId)),
      ...(p.supplierId ? [p.supplierId] : []),
      ...batchIds(p.lines),
    ],
  },
  // Money (or goods) for a company return made with settlement "later" (plan §9.3, Phase 4): a
  // `returns` record of kind "settlement". `credited` → supplier ledger `${id}:l`; `cashBack` is
  // cash IN; replacement goods → purchase `${id}:pu` with movements `${id}:pu:m${i}`.
  "purchaseReturn.settle": {
    collection: "returns",
    permission: "purchase.manage",
    input: purchaseReturnSettleInput,
    payload: purchaseReturnSettlePayload,
    entityIds: (p: {
      id: string;
      returnId: string;
      supplierId: string | null;
      credited: number;
      replacement?: {
        lines: Array<{ productId: string; batchId?: string | null }>;
      };
    }) => [
      p.id,
      p.returnId,
      ...(p.supplierId ? [p.supplierId] : []),
      ...(p.credited > 0 ? [settlementIds.ledger(p.id)] : []),
      ...(p.replacement
        ? [
            settlementIds.purchase(p.id),
            ...p.replacement.lines.map((_, i) =>
              settlementIds.movement(p.id, i),
            ),
            ...new Set(p.replacement.lines.map((l) => l.productId)),
            ...batchIds(p.replacement.lines),
          ]
        : []),
    ],
  },
  // Cancels a settlement keyed in wrong: ledger `${settleId}:vl` reverses the credit, its cash
  // counts back out, and its replacement purchase is cancelled (purchase-void rules).
  "purchaseReturn.settleVoid": {
    collection: "returns",
    permission: "purchase.manage",
    input: purchaseReturnSettleVoidInput,
    payload: purchaseReturnSettleVoidPayload,
    entityIds: (p: {
      settleId: string;
      returnId?: string;
      supplierId?: string | null;
      credited?: number;
      lines: Array<{ productId: string; batchId?: string | null }>;
    }) => [
      p.settleId,
      ...(p.returnId ? [p.returnId] : []),
      ...(p.supplierId ? [p.supplierId] : []),
      ...(p.credited !== 0 ? [settlementIds.voidLedger(p.settleId)] : []),
      ...(p.lines.length > 0
        ? [
            settlementIds.purchase(p.settleId),
            ...new Set(p.lines.map((l) => l.productId)),
            ...batchIds(p.lines),
          ]
        : []),
    ],
  },
  // A return made by mistake (sale or purchase): goods and balances go back as they were. A company
  // return with active settlements is refused (HAS_SETTLEMENTS).
  "return.void": {
    collection: "returns",
    permission: "sale.void",
    input: returnVoidInput,
    payload: returnVoidPayload,
    entityIds: (p: {
      id: string;
      partyId?: string | null;
      stock: Array<{ productId: string; batchId?: string | null }>;
    }) => [
      p.id,
      ...new Set(p.stock.map((l) => l.productId)),
      ...(p.partyId ? [p.partyId] : []),
      ...batchIds(p.stock),
    ],
  },
  // The short list ("ঘাটতি খাতা", pharmacy, plan §7.6). Opened to cashiers (sale.create): this
  // widens the `actorIsProven` assumption ("a cashier can only sell"); the writes are low-value and
  // the server limits rows per person per day (src/lib/short-list.ts SHORT_LIST_DAILY_LIMIT).
  // An advance is the customer's deposit: payment `${id}:adv` on their account.
  "shortList.add": {
    collection: "shortList",
    permission: "sale.create",
    input: shortListAddInput,
    payload: shortListAddPayload,
    entityIds: (p: {
      id: string;
      customerId: string | null;
      advance: number;
    }) => [
      p.id,
      ...(p.advance > 0 ? [shortListAdvanceId(p.id)] : []),
      ...(p.advance > 0 && p.customerId ? [p.customerId] : []),
    ],
  },
  // A row's status (open → ordered → done), details, or the sale that used its advance.
  "shortList.update": {
    collection: "shortList",
    permission: "sale.create",
    input: shortListUpdateInput,
    payload: shortListUpdatePayload,
    entityIds: (p: { id: string }) => [p.id],
  },
  // Rows done: by hand, or by the purchase that brought the items in.
  "shortList.close": {
    collection: "shortList",
    permission: "sale.create",
    input: shortListCloseInput,
    payload: shortListClosePayload,
    entityIds: (p: { ids: string[] }) => [...new Set(p.ids)],
  },
  "unit.save": {
    collection: "settings",
    permission: "product.edit",
    input: unitSaveInput,
    payload: unitSavePayload,
    entityIds: (p: { code: string }) => [unitSettingKey(p.code)],
  },
  "paymentMethod.save": {
    collection: "settings",
    permission: "product.edit",
    input: paymentMethodSaveInput,
    payload: paymentMethodSavePayload,
    entityIds: (p: { code: string }) => [methodSettingKey(p.code)],
  },
  "setting.set": {
    collection: "settings",
    permission: "settings.manage",
    input: settingSetInput,
    payload: settingSetPayload,
    entityIds: (p: { key: string }) => [p.key],
  },
} as const satisfies Record<string, CommandDef>;

export type CommandType = keyof typeof COMMANDS;
export type CommandInput<T extends CommandType> = z.infer<
  (typeof COMMANDS)[T]["input"]
>;
/** What callers may pass (defaults not yet applied). Handlers receive the parsed CommandInput. */
export type CommandArgs<T extends CommandType> = z.input<
  (typeof COMMANDS)[T]["input"]
>;
export type CommandPayload<T extends CommandType> = z.infer<
  (typeof COMMANDS)[T]["payload"]
>;

export function isCommandType(value: string): value is CommandType {
  return Object.hasOwn(COMMANDS, value);
}

export function entityIdsOf(type: CommandType, payload: unknown): string[] {
  return (COMMANDS[type].entityIds as (p: unknown) => string[])(payload);
}
