"use client";

import { useLiveQuery } from "dexie-react-hooks";
import { useTranslations } from "next-intl";
import { useCallback, useMemo } from "react";
import { useCommand } from "@/data/hooks";
import { useDataModeStore } from "@/data/mode-store";
import { applyServerDocs } from "@/db/local/apply-server";
import { getLocalDb } from "@/db/local/db";
import { useFormat } from "@/i18n/use-format";
import { formatPackQty, levelsOf, type PackLevel } from "@/lib/packs";
import {
  makeUnitHelpers,
  UNIT_KEY_PREFIX,
  type UnitCode,
  unitRecordsFromSettings,
} from "@/lib/units";
import { useBusinessType } from "./use-business-type";

/**
 * The shop's units (built-in and its own). Read from the device database in both modes, like every
 * shop setting, so a screen never waits for it and it works offline. Until it has loaded, the
 * built-in units show as shipped. A grocery shop's pickers leave the pharmacy units (tablet,
 * strip...) out; a record that names one still shows its name.
 */
export function useUnits() {
  const t = useTranslations("units");
  const businessType = useBusinessType();
  const rows = useLiveQuery(
    () =>
      getLocalDb().settings.where("id").startsWith(UNIT_KEY_PREFIX).toArray(),
    [],
  );
  return useMemo(
    () =>
      makeUnitHelpers(
        unitRecordsFromSettings(rows ?? []),
        (code) => t(code as never),
        businessType,
      ),
    [rows, t, businessType],
  );
}

/**
 * A stock quantity (milli base units) as the person reads it: in the product's levels when it has
 * packs ("4 box 7 strip 6 tab"), otherwise the quantity and its unit ("12.5 kg"), as before.
 */
export function usePackQty() {
  const { name } = useUnits();
  const f = useFormat();
  return useCallback(
    (
      milliBase: number,
      product: { unit: UnitCode; packs?: readonly PackLevel[] | null },
    ) =>
      product.packs?.length
        ? formatPackQty(milliBase, levelsOf(product), name, f.number)
        : `${f.qty(milliBase)} ${name(product.unit)}`,
    [name, f],
  );
}

/**
 * Saves one unit (add, rename, change, remove, restore). Online, the saved record is also put on
 * the device so every screen shows it at once (the same as saving any shop setting).
 */
export function useSaveUnit() {
  const run = useCommand();
  return useCallback(
    async (input: {
      code: string;
      name: string;
      decimals: 0 | 1 | 2 | 3;
      removed: boolean;
    }) => {
      const outcome = await run("unit.save", input);
      if (useDataModeStore.getState().mode !== "online") return;
      const docs = (outcome.docs ?? [])
        .filter((c) => c.collection === "settings")
        .map((c) => c.doc);
      await getLocalDb().transaction("rw", getLocalDb().tables, () =>
        applyServerDocs(getLocalDb(), "settings", docs),
      );
    },
    [run],
  );
}
