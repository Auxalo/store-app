import { readFile } from "node:fs/promises";
import {
  type CatalogStatus,
  isRxClass,
  type RxClass,
  stricterRx,
} from "@/lib/catalog";
import { nameKey } from "./parse";

/**
 * The operator's corrections (scripts/catalog/overrides.json; plan §4.1, §4.2 step 5), applied by
 * every build, so a fix needs no release:
 *
 * - `classes`: generic → prescription class. The seed ships ONLY uncontroversial systemic
 *   antibacterials (`antibiotic`) and a few clearly over-the-counter medicines (`otc`). The
 *   `psychotropic` and `narcotic` lists stay EMPTY until a registered pharmacist and a lawyer have
 *   checked them against the Narcotics Control Act 2018 schedule (plan Q4); the mechanism is here
 *   so Phase 2 can use them. Everything not listed is `unknown`.
 * - `items`: per catalog item (by its id, `dar:<DAR no.>` or `raw:<source key>`): a status (banned,
 *   recalled with batch keys, ...), class, cold chain, Bangla brand, operator pack sizes, a merge.
 * - `matches`: a near miss the operator approved from the review queue: source key → item id.
 * - `forms`: a raw dosage-form spelling → canonical form id.
 * - `companies`: short names by company name.
 */

/** A class entry: a generic, or several that only together make the class (with `whole`). */
export type ClassEntry =
  | string
  | {
      /** One generic, or "a + b + c". */
      generic: string;
      /** Only these forms (ids, or the groups "oral" / "systemic"). */
      forms?: string[];
      /** All the generics present: the class is the whole item's (an ORS sachet). */
      whole?: boolean;
    };

export interface ItemOverride {
  status?: CatalogStatus;
  recallBatchKeys?: string[];
  rx?: RxClass;
  coldChain?: boolean;
  brandBn?: string;
  mergedInto?: string;
  packs?: Array<Record<string, unknown>>;
  note?: string;
}

export interface Overrides {
  classes?: Partial<Record<RxClass, ClassEntry[]>> & { _needsReview?: string };
  items?: Record<string, ItemOverride>;
  matches?: Record<string, string>;
  forms?: Record<string, string>;
  companies?: Record<string, { short?: string; name?: string }>;
}

/** Reads one or more overrides files and merges them (later files win, lists add up). */
export async function loadOverrides(paths: string[]): Promise<Overrides> {
  const all: Overrides[] = [];
  for (const path of paths)
    all.push(JSON.parse(await readFile(path, "utf8")) as Overrides);
  return mergeOverrides(...all);
}

export function mergeOverrides(...list: Overrides[]): Overrides {
  const out: Overrides = {
    classes: {},
    items: {},
    matches: {},
    forms: {},
    companies: {},
  };
  for (const o of list) {
    for (const [k, v] of Object.entries(o.classes ?? {})) {
      if (!isRxClass(k) || !Array.isArray(v)) continue;
      const classes = out.classes as Record<RxClass, ClassEntry[]>;
      classes[k] = [...(classes[k] ?? []), ...(v as ClassEntry[])];
    }
    Object.assign(out.items as object, o.items ?? {});
    Object.assign(out.matches as object, o.matches ?? {});
    Object.assign(out.forms as object, o.forms ?? {});
    Object.assign(out.companies as object, o.companies ?? {});
  }
  return out;
}

const ORAL = [
  "tab",
  "tab-fc",
  "tab-chew",
  "tab-disp",
  "tab-eff",
  "tab-sr",
  "tab-dr",
  "tab-odt",
  "cap",
  "cap-sr",
  "cap-dr",
  "softgel",
  "syrup",
  "susp",
  "pfs",
  "oral-sol",
  "elixir",
  "emulsion",
  "oral-drops",
  "sachet",
];
const FORM_GROUPS: Record<string, string[]> = {
  oral: ORAL,
  systemic: [...ORAL, "inj", "inj-amp", "inj-powder", "inj-pfs", "infusion"],
};

interface CompiledEntry {
  rx: RxClass;
  generics: string[][];
  forms: Set<string> | null;
  whole: boolean;
}

const words = (s: string) => nameKey(s).split(" ").filter(Boolean);

/** Whether a generic (its words) is the entry's generic: every entry word is one of its words. */
const covers = (entry: string[], generic: string[]) =>
  entry.every((w) => generic.includes(w));

/** Classifies items by their generics and form, with the `classes` of the overrides. */
export class Classifier {
  private readonly entries: CompiledEntry[] = [];

  constructor(overrides: Overrides) {
    for (const [rx, list] of Object.entries(overrides.classes ?? {})) {
      if (!isRxClass(rx) || !Array.isArray(list)) continue;
      for (const e of list) {
        const entry = typeof e === "string" ? { generic: e } : e;
        const forms = entry.forms?.flatMap((f) => FORM_GROUPS[f] ?? [f]);
        this.entries.push({
          rx,
          generics: entry.generic
            .split("+")
            .map(words)
            .filter((w) => w.length),
          forms: forms ? new Set(forms) : null,
          whole: !!entry.whole,
        });
      }
    }
  }

  /** The class of one generic on its own (ignoring forms; for the generics table). */
  genericClass(name: string): RxClass | undefined {
    const g = words(name);
    let rx: RxClass | undefined;
    for (const e of this.entries)
      if (e.generics.length === 1 && covers(e.generics[0], g))
        rx = rx ? stricterRx(rx, e.rx) : e.rx;
    return rx;
  }

  /**
   * An item's class: a `whole` entry whose generics are all there classifies the item; otherwise
   * each generic takes the strictest entry that names it (unknown when none does), and the item the
   * strictest of its generics. No generics: unknown.
   */
  itemClass(generics: string[], formId: string): RxClass {
    const gw = generics.map(words);
    if (gw.length === 0) return "unknown";
    const allowed = (e: CompiledEntry) => !e.forms || e.forms.has(formId);
    let whole: RxClass | null = null;
    for (const e of this.entries)
      if (
        e.whole &&
        allowed(e) &&
        e.generics.every((eg) => gw.some((g) => covers(eg, g)))
      )
        whole = whole ? stricterRx(whole, e.rx) : e.rx;
    if (whole) return whole;
    let item: RxClass | null = null;
    for (const g of gw) {
      let cls: RxClass | null = null;
      for (const e of this.entries)
        if (
          !e.whole &&
          allowed(e) &&
          e.generics.length === 1 &&
          covers(e.generics[0], g)
        )
          cls = cls ? stricterRx(cls, e.rx) : e.rx;
      item = stricterRx(item, cls ?? "unknown");
    }
    return item ?? "unknown";
  }
}
