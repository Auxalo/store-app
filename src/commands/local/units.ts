import type { StoreDB } from "@/db/local/db";
import {
  type Decimals,
  mergeUnits,
  UNIT_KEY_PREFIX,
  unitDecimals,
  unitRecordsFromSettings,
  unitSettingKey,
} from "@/lib/units";
import type { CommandInput, CommandPayload } from "../definitions";
import { ConflictError } from "../errors";
import type { LocalContext } from "./registry";

/** How many decimals each of the shop's units allows, as saved on this device. */
export async function shopUnitDecimals(
  db: StoreDB,
): Promise<(code: string) => Decimals> {
  const rows = await db.settings
    .where("id")
    .startsWith(UNIT_KEY_PREFIX)
    .toArray();
  const units = mergeUnits(unitRecordsFromSettings(rows));
  return (code) => unitDecimals(code, units);
}

/**
 * Saves one of the shop's units (adds it, renames it, changes whole/loose, removes or restores it).
 * It is a shop setting, one record per unit, so two devices adding different units never clash.
 * A unit that a product still uses cannot be removed: those products would be left with a unit
 * nobody can pick. A unit a product is sold in by the pack (a strip, or the tablet a strip is made
 * of) stays whole: a pack level is never split.
 */
export async function unitSave(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"unit.save">,
  now: string,
): Promise<CommandPayload<"unit.save">> {
  if (input.removed) {
    const inUse = await db.products
      .filter((p) => !p.deletedAt && p.unit === input.code)
      .count();
    if (inUse > 0) throw new ConflictError("UNIT_IN_USE");
  }
  // Only a unit that is whole now and becomes loose can be in a pack (a pack level is always
  // whole), so renaming kg or restoring litre never reads the products at all.
  const wasWhole = (await shopUnitDecimals(db))(input.code) === 0;
  if (input.decimals > 0 && wasWhole) {
    const inPacks = await db.products
      .filter(
        (p) =>
          !p.deletedAt &&
          !!p.packs?.length &&
          (p.unit === input.code ||
            p.packs.some((level) => level.unit === input.code)),
      )
      .count();
    if (inPacks > 0) throw new ConflictError("UNIT_IN_PACKS");
  }
  const key = unitSettingKey(input.code);
  const existing = await db.settings.get(key);
  await db.settings.put({
    id: key,
    key,
    value: {
      name: input.name,
      decimals: input.decimals,
      removed: input.removed,
    },
    storeId: ctx.storeId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    updatedBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: (existing?.version ?? 0) + 1,
    deletedAt: null,
    syncSeq: existing?.syncSeq,
  });
  return { ...input, baseVersion: existing?.version ?? 0 };
}
