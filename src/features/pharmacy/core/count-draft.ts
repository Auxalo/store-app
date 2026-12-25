import type {
  CountFilter,
  CountKeep,
  CountSheet,
  CountSheetLine,
  CountSheetProduct,
} from "@/data/stock-count";
import type { Level } from "@/lib/packs";
import { parseQty, roundToUnit } from "@/lib/qty";

/**
 * A stock count while it is being taken (plan §9.5), as pure code: what was typed per batch, the
 * batches found on the shelf, and the `stock.count` lines they become. Quantities are milli BASE
 * units. A line nobody counted is left out of the count: it is not zero.
 */

/** A batch on the shelf that the sheet does not have. */
export interface FoundBatch {
  batchId: string;
  productId: string;
  batchNo: string;
  expiry: string;
  /** What "the records do not have it" is as of. Absent: the sheet's. */
  asOfSyncSeq?: number;
}

/** A count on its way: exactly what was sent, until the answer is known. */
export interface CountSent {
  id: string;
  asOfSyncSeq: number;
  lines: CountSaveLine[];
  scope: string;
  note: string;
}

export interface CountDraft {
  /**
   * The next count's id. One id is only ever one content: what was sent under it is kept in `sent`
   * and sent again as it was, and anything else goes under a new id (./count-save.ts).
   */
  id: string;
  filter: CountFilter;
  /** What was counted, for the record ("Shelf A"). */
  scope: string;
  startedAt: string;
  sheet: CountSheet;
  /** By line key (the batch id, or `pool:${productId}`). */
  counted: Record<string, number>;
  found: FoundBatch[];
  /** Typed lines the records' figure is still to be read for, and when each was typed (epoch ms). */
  waiting?: Record<string, number>;
  /** Lines to count again: their stock moved and nobody can say whether before the count or after. */
  again?: string[];
  /** Sent, and no answer yet (or none that arrived). */
  sent?: CountSent;
}

/** At most this many batches go in one count (the command's own limit). */
export const COUNT_MAX_LINES = 1000;

export interface CountSaveLine {
  key: string;
  productId: string;
  productName: string;
  batchId: string | null;
  newBatch?: {
    batchId: string;
    batchNo: string;
    expiry: string;
    mfgDate: null;
  };
  expected: number;
  counted: number;
  /** Set when `expected` is as of something later than the sheet. */
  asOfSyncSeq?: number;
}

/** Every line that was counted, in the sheet's order, the found batches after their product's own. */
export function countedLines(
  draft: Pick<CountDraft, "sheet" | "counted" | "found">,
): CountSaveLine[] {
  const out: CountSaveLine[] = [];
  const asOf = (own: number | undefined) =>
    own !== undefined && own !== draft.sheet.asOfSyncSeq
      ? { asOfSyncSeq: own }
      : {};
  for (const p of draft.sheet.products) {
    const own = new Set<string>();
    for (const l of p.lines) {
      own.add(l.key);
      const counted = draft.counted[l.key];
      if (counted === undefined) continue;
      out.push({
        key: l.key,
        productId: p.productId,
        productName: p.name,
        batchId: l.batchId,
        expected: l.expected,
        counted,
        ...asOf(l.asOfSyncSeq),
      });
    }
    for (const b of draft.found) {
      // (A found batch the reloaded sheet has by now is that sheet's line, counted above.)
      if (b.productId !== p.productId || own.has(b.batchId)) continue;
      const counted = draft.counted[b.batchId];
      if (counted === undefined || counted <= 0) continue;
      out.push({
        key: b.batchId,
        productId: p.productId,
        productName: p.name,
        batchId: b.batchId,
        newBatch: {
          batchId: b.batchId,
          batchNo: b.batchNo,
          expiry: b.expiry,
          mfgDate: null,
        },
        expected: 0,
        counted,
        ...asOf(b.asOfSyncSeq),
      });
    }
  }
  return out;
}

export interface CountProgress {
  lines: number;
  counted: number;
  /** Counted lines that differ from the records. */
  different: number;
}

export function countProgress(
  draft: Pick<CountDraft, "sheet" | "counted" | "found">,
): CountProgress {
  const done = countedLines(draft);
  return {
    lines:
      draft.sheet.products.reduce((n, p) => n + p.lines.length, 0) +
      done.filter((l) => l.newBatch).length,
    counted: done.length,
    different: done.filter((l) => l.counted !== l.expected).length,
  };
}

/** What must still be on a sheet read again for this draft: whatever was typed. */
export function keepOf(draft: CountDraft): CountKeep {
  const lines = new Set(Object.keys(draft.counted));
  const products = new Set([
    ...draft.sheet.products
      .filter((p) => p.lines.some((l) => lines.has(l.key)))
      .map((p) => p.productId),
    ...draft.found.filter((b) => lines.has(b.batchId)).map((b) => b.productId),
  ]);
  return { products, lines };
}

/**
 * How soon after a line was typed a figure read for it is still the figure at the moment its shelf
 * was counted. Read later than this, a figure that moved cannot say whether the goods left before or
 * after they were counted.
 */
export const COUNTED_NOW_MS = 60_000;

/**
 * A line's boxes changed. A figure typed for the first time is the moment its shelf was counted: what
 * the records say then is read again for it (`waiting`), so a sale made since the sheet was opened is
 * not taken out twice, and one made after it keeps its effect. `more`: the same count still being
 * typed ("9" and then "5"), which keeps the figure it has.
 */
export function withTyped(
  draft: CountDraft,
  key: string,
  value: number | undefined,
  nowMs: number,
  more = false,
): CountDraft {
  const counted = { ...draft.counted };
  const waiting = { ...draft.waiting };
  if (value === undefined) {
    delete counted[key];
    delete waiting[key];
  } else {
    if (!more || counted[key] === undefined) waiting[key] = nowMs;
    counted[key] = value;
  }
  return {
    ...draft,
    counted,
    waiting,
    again: draft.again?.filter((k) => k !== key),
  };
}

/** The products whose typed lines still wait for the records' figure. */
export function waitingProducts(draft: CountDraft): string[] {
  const keys = new Set(Object.keys(draft.waiting ?? {}));
  if (keys.size === 0) return [];
  return [
    ...new Set([
      ...draft.sheet.products
        .filter((p) => p.lines.some((l) => keys.has(l.key)))
        .map((p) => p.productId),
      ...draft.found.filter((b) => keys.has(b.batchId)).map((b) => b.productId),
    ]),
  ];
}

export interface Freshened {
  draft: CountDraft;
  /** Names of products that are gone, with what was typed for them. */
  gone: string[];
  /** Names of products with a line to count again (its stock moved, nobody can say when). */
  again: string[];
}

/**
 * The draft on figures read again (`readAt`: when that reading began; `only`: just these products
 * were read, else the whole sheet):
 *   - a line nobody counted takes the new figure;
 *   - a counted line keeps the figure it was counted against, and what that is as of;
 *   - a line waiting for its figure takes the new one, unless it was typed too long ago and the
 *     figure moved: then it is to be counted again.
 */
export function freshened(
  draft: CountDraft,
  fresh: CountSheet,
  readAt: number,
  only?: ReadonlySet<string>,
): Freshened {
  const sheetAsOf = draft.sheet.asOfSyncSeq;
  const counted = { ...draft.counted };
  const waiting = { ...draft.waiting };
  const again = new Set(draft.again);
  const goneNames: string[] = [];
  const againNames = new Set<string>();
  const before = new Map(draft.sheet.products.map((p) => [p.productId, p]));
  const foundBy = new Map(draft.found.map((b) => [b.batchId, b]));
  const forget = (key: string) => {
    delete counted[key];
    delete waiting[key];
  };

  const merged = (now: CountSheetProduct): CountSheetProduct => {
    const was = before.get(now.productId);
    const old = new Map(was?.lines.map((l) => [l.key, l]));
    const lines = now.lines.map((l): CountSheetLine => {
      const line = { ...l, asOfSyncSeq: fresh.asOfSyncSeq };
      const own = old.get(l.key);
      const found = foundBy.get(l.key);
      if (counted[l.key] === undefined || (!own && !found)) return line;
      const expected = own?.expected ?? 0;
      const asOfSyncSeq = (own ?? found)?.asOfSyncSeq ?? sheetAsOf;
      const typedAt = waiting[l.key];
      // (Typed after this reading began: it waits for the next one.)
      if (typedAt === undefined || typedAt > readAt)
        return { ...line, expected, asOfSyncSeq };
      if (l.expected !== expected && readAt - typedAt > COUNTED_NOW_MS) {
        forget(l.key);
        again.add(l.key);
        againNames.add(now.name);
      } else delete waiting[l.key];
      return line;
    });
    // A counted batch that is no longer on its own: merged into another since.
    const present = new Set(now.lines.map((l) => l.key));
    for (const l of was?.lines ?? []) {
      if (present.has(l.key) || counted[l.key] === undefined) continue;
      if (waiting[l.key] === undefined)
        lines.push({ ...l, asOfSyncSeq: l.asOfSyncSeq ?? sheetAsOf });
      else {
        forget(l.key);
        againNames.add(now.name);
      }
    }
    return { ...now, shelf: now.shelf || (was?.shelf ?? ""), lines };
  };

  const nowOf = new Map(fresh.products.map((p) => [p.productId, p]));
  const lost = draft.sheet.products.filter(
    (p) => (!only || only.has(p.productId)) && !nowOf.has(p.productId),
  );
  for (const p of lost) {
    const keys = [
      ...p.lines.map((l) => l.key),
      ...draft.found
        .filter((b) => b.productId === p.productId)
        .map((b) => b.batchId),
    ];
    if (keys.some((k) => counted[k] !== undefined)) goneNames.push(p.name);
    for (const key of keys) forget(key);
  }
  const lostIds = new Set(lost.map((p) => p.productId));
  const products = only
    ? draft.sheet.products.flatMap((p) => {
        const now = nowOf.get(p.productId);
        return lostIds.has(p.productId) ? [] : now ? [merged(now)] : [p];
      })
    : fresh.products.map(merged);
  const onSheet = new Set(products.flatMap((p) => p.lines.map((l) => l.key)));
  const found = draft.found
    .filter((b) => !onSheet.has(b.batchId) && !lostIds.has(b.productId))
    .map((b) => {
      const read = !only || only.has(b.productId);
      const typedAt = waiting[b.batchId];
      if (!read || typedAt === undefined || typedAt > readAt)
        return { ...b, asOfSyncSeq: b.asOfSyncSeq ?? sheetAsOf };
      // (Still unknown to the records: nothing was expected, then or now.)
      delete waiting[b.batchId];
      return { ...b, asOfSyncSeq: fresh.asOfSyncSeq };
    });
  return {
    draft: {
      ...draft,
      sheet: only ? { ...draft.sheet, products } : { ...fresh, products },
      counted,
      waiting,
      again: [...again].filter((k) => onSheet.has(k)),
      found,
    },
    gone: goneNames,
    again: [...againNames],
  };
}

/**
 * The draft without the lines a count just saved (null: nothing is left to do). They leave the sheet
 * as well: its figures are from before that count, so counting one again on it would count the
 * difference twice.
 */
export function withoutSaved(
  draft: CountDraft,
  saved: readonly CountSaveLine[],
): CountDraft | null {
  const gone = new Set(saved.map((l) => l.key));
  const counted = Object.fromEntries(
    Object.entries(draft.counted).filter(([key]) => !gone.has(key)),
  );
  if (Object.keys(counted).length === 0 && !draft.again?.length) return null;
  return {
    ...draft,
    sheet: {
      ...draft.sheet,
      products: draft.sheet.products
        .map((p) => ({ ...p, lines: p.lines.filter((l) => !gone.has(l.key)) }))
        .filter(
          (p, i) =>
            p.lines.length > 0 || draft.sheet.products[i].lines.length === 0,
        ),
    },
    counted,
    waiting: Object.fromEntries(
      Object.entries(draft.waiting ?? {}).filter(([key]) => !gone.has(key)),
    ),
    found: draft.found.filter((b) => !gone.has(b.batchId)),
  };
}

/**
 * A count typed in several levels at once ("4 box 7 strip 6 tab"): the texts of the boxes, by the
 * level's base size, added up in milli base units. Null when every box is empty (not counted);
 * undefined when one is not a number that fits.
 */
export function countFromLevels(
  levels: readonly Pick<Level, "base">[],
  texts: Readonly<Record<number, string>>,
  /** How many decimals the base unit takes (0: whole tablets). */
  decimals: 0 | 1 | 2 | 3 = 3,
): number | null | undefined {
  let sum = 0;
  let any = false;
  for (const level of levels) {
    const text = (texts[level.base] ?? "").trim();
    if (text === "") continue;
    const qty = parseQty(text);
    if (qty === null || qty < 0) return undefined;
    // A pack is counted whole (loose tablets have their own box).
    if (qty !== roundToUnit(qty, level.base > 1 ? 0 : decimals))
      return undefined;
    any = true;
    sum += qty * level.base;
  }
  return any ? sum : null;
}

/** A counted quantity split over the levels, biggest first ("4 box 7 strip 6 tab"). */
export function levelsFromCount(
  levels: readonly Pick<Level, "base">[],
  value: number | undefined,
): Record<number, string> {
  if (value === undefined) return {};
  const out: Record<number, string> = {};
  let rest = value;
  for (const level of [...levels].sort((a, b) => b.base - a.base)) {
    const size = level.base * 1000;
    const n = level.base > 1 ? Math.floor(rest / size) : rest / 1000;
    rest -= n * size;
    if (n > 0) out[level.base] = String(n);
  }
  if (Object.keys(out).length === 0)
    out[Math.min(...levels.map((l) => l.base))] = "0";
  return out;
}

/** The products a search leaves on the sheet (name, shelf, batch no.). */
export function sheetSearch(
  products: readonly CountSheetProduct[],
  words: readonly string[],
  normalize: (text: string) => string,
): CountSheetProduct[] {
  if (words.length === 0) return [...products];
  return products.filter((p) => {
    const text = normalize(
      [p.name, p.nameBn, p.shelf, ...p.lines.map((l) => l.batchNo)].join(" "),
    );
    return words.every((w) => text.includes(w));
  });
}
