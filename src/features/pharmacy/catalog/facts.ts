import type {
  CatalogGenericRow,
  CatalogItemRow,
  PharmacyProduct,
} from "@/db/local/types";
import {
  type CatalogCounterRule,
  catalogCounterRule,
  effectiveRx,
  medicineAliases,
  type RxClass,
} from "@/lib/catalog";
import type { UnitCode } from "@/lib/units";
import type { CatalogDB } from "./db";
import { CATALOG_META, type CatalogState } from "./keys";
import type { CatalogHit } from "./search";

/**
 * What the counter and the commands need of the catalog for a few medicines: their rows and the
 * live catalog version (an owner's "checked, legal" on a banned medicine holds for one version).
 * Read BEFORE a command's transaction (src/commands/local/run.ts): the catalog is another database,
 * and waiting on it inside the shop's transaction would end that transaction.
 */
export interface CatalogFacts {
  /** The live catalog's version on this device; null: none downloaded yet. */
  version: number | null;
  items: ReadonlyMap<string, CatalogItemRow>;
}

export const NO_CATALOG_FACTS: CatalogFacts = {
  version: null,
  items: new Map(),
};

export async function catalogFactsFor(
  db: CatalogDB,
  ids: Iterable<string | null | undefined>,
): Promise<CatalogFacts> {
  const wanted = [...new Set([...ids].filter((id): id is string => !!id))];
  if (wanted.length === 0) return NO_CATALOG_FACTS;
  try {
    const [meta, rows] = await Promise.all([
      db.meta.get(CATALOG_META.state),
      db.items.bulkGet(wanted),
    ]);
    const state = meta?.value as CatalogState | undefined;
    return {
      version: state?.version ?? null,
      items: new Map(
        rows.filter((r) => !!r).map((r) => [r.id, r as CatalogItemRow]),
      ),
    };
  } catch {
    // No catalog on this device (blocked storage, an old browser): the counter works without it.
    return NO_CATALOG_FACTS;
  }
}

/** A sale line's register snapshot for a medicine (plan §4.7): its class and generic, now. */
export function salePhSnapshot(
  ph: Pick<PharmacyProduct, "catalogId" | "rxClass" | "generic">,
  facts: CatalogFacts,
): { rx: RxClass; gen: string } {
  const item = ph.catalogId ? facts.items.get(ph.catalogId) : undefined;
  return {
    rx: effectiveRx(item?.rx, ph.rxClass),
    gen: (ph.generic || item?.genericText || "").slice(0, 300),
  };
}

/** The counter rule of a medicine (banned, recalled batches, info, ok). */
export function counterRuleOf(
  ph: Pick<PharmacyProduct, "catalogId" | "bannedOk">,
  facts: CatalogFacts,
): CatalogCounterRule {
  const item = ph.catalogId ? facts.items.get(ph.catalogId) : undefined;
  return catalogCounterRule(item, ph.bannedOk, facts.version);
}

/** What "add to my shop" prefills from a catalog hit (plan §4.6). */
export interface MedicineDraft {
  name: string;
  /** The form's base unit; "pcs" when the form is unknown. */
  unit: UnitCode;
  aliases: string;
  rxClass: RxClass;
  coldChain: boolean;
  pharmacy: {
    catalogId: string;
    genericIds: string[];
    companyId: string;
    formId: string;
    catalogSeenV: number;
  };
}

export function medicineDraft(
  hit: CatalogHit,
  generics: ReadonlyArray<Pick<CatalogGenericRow, "id" | "name">> = [],
): MedicineDraft {
  const { item } = hit;
  const generic =
    item.genericText ||
    generics
      .filter((g) => item.genericIds.includes(g.id))
      .map((g) => g.name)
      .join(" + ");
  return {
    name: hit.name,
    unit: (hit.form?.base as UnitCode | undefined) ?? "pcs",
    aliases: medicineAliases({
      generic,
      strength: item.strength,
      company: hit.company?.short || hit.company?.name,
    }),
    rxClass: item.rx,
    coldChain: item.coldChain,
    pharmacy: {
      catalogId: item.id,
      genericIds: item.genericIds,
      companyId: item.companyId,
      formId: item.formId,
      catalogSeenV: item.v,
    },
  };
}
