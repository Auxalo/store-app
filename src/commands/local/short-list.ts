import type { StoreDB } from "@/db/local/db";
import {
  shortListChangeFields,
  shortListCloseFields,
} from "@/db/local/short-list-effects";
import { canMoveShortList, shortListAdvanceId } from "@/lib/short-list";
import type { CommandInput, CommandPayload } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
import { paymentCreate } from "./purchasing";
import type { LocalContext } from "./registry";

/**
 * "ঘাটতি খাতা" (the short list, pharmacy, plan §7.6) on the device. Opened to cashiers (sale.create).
 *
 * An advance (অগ্রিম) is the customer's deposit: an ordinary customer payment `${id}:adv` (with its
 * ledger entry `${id}:adv:l`), written in the same transaction as the row, so it is their store
 * credit at once. The counter uses it when the item is sold to them and marks the row
 * (`advanceSaleId`, via shortList.update).
 */

export async function shortListAdd(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"shortList.add">,
  now: string,
): Promise<CommandPayload<"shortList.add">> {
  if (await db.shortList.get(input.id))
    throw new AlreadyExistsError("shortList");
  // The advance first: an unknown customer refuses the whole row (nothing is half written).
  if (input.advance > 0 && input.customerId)
    await paymentCreate(
      db,
      ctx,
      "customer",
      {
        id: shortListAdvanceId(input.id),
        partyId: input.customerId,
        amount: input.advance,
        method: input.paymentMethod,
        note: input.name,
      },
      now,
    );
  await db.shortList.add({
    id: input.id,
    storeId: ctx.storeId,
    productId: input.productId,
    catalogId: input.catalogId,
    name: input.name,
    qtyText: input.qtyText,
    ...(input.qtyBase !== undefined ? { qtyBase: input.qtyBase } : {}),
    customerId: input.customerId,
    customerPhone: input.customerPhone,
    advance: input.advance,
    advanceSaleId: null,
    status: "open",
    companyId: input.companyId,
    note: input.note,
    closedBy: null,
    closedAt: null,
    createdBy: ctx.actorUserId,
    createdAt: now,
    updatedAt: now,
    deviceId: ctx.deviceId,
    version: 1,
    deletedAt: null,
  });
  return input;
}

export async function shortListUpdate(
  db: StoreDB,
  _ctx: LocalContext,
  input: CommandInput<"shortList.update">,
  now: string,
): Promise<CommandPayload<"shortList.update">> {
  const row = await db.shortList.get(input.id);
  if (!row || row.deletedAt) throw new NotFoundError("shortList");
  const { changes } = input;
  // open → ordered → done (or back to open from ordered); done is final.
  if (
    changes.status !== undefined &&
    changes.status !== row.status &&
    !canMoveShortList(row.status, changes.status)
  )
    throw new ConflictError("SHORT_LIST_STATUS");
  // An advance is used once, by one sale.
  if (changes.advanceSaleId !== undefined) {
    if (!((row.advance ?? 0) > 0)) throw new ConflictError("NO_ADVANCE");
    if (row.advanceSaleId && row.advanceSaleId !== changes.advanceSaleId)
      throw new ConflictError("ADVANCE_USED");
  }
  await db.shortList.update(row.id, {
    ...shortListChangeFields(row.status, changes, now),
    version: row.version + 1,
    updatedAt: now,
  });
  return { ...input, baseVersion: row.version };
}

/**
 * Marks rows done: by hand, or by the purchase that brought the items in (`purchaseId`). Rows
 * already done, or not on this device, are left as they are; at least one must be here.
 */
export async function shortListClose(
  db: StoreDB,
  _ctx: LocalContext,
  input: CommandInput<"shortList.close">,
  now: string,
): Promise<CommandPayload<"shortList.close">> {
  let found = 0;
  for (const id of new Set(input.ids)) {
    const row = await db.shortList.get(id);
    if (!row || row.deletedAt) continue;
    found += 1;
    if (row.status === "done") continue;
    await db.shortList.update(id, {
      ...shortListCloseFields(input.purchaseId, now),
      version: row.version + 1,
      updatedAt: now,
    });
  }
  if (found === 0) throw new NotFoundError("shortList");
  return input;
}
