import type { Poisha } from "./money";

/**
 * "Turnover vs VAT lines" (plan §1.2, §10): information only. A shop's turnover next to the ৳50 lakh
 * a year line, month by month, so an owner sees it coming and asks their VAT adviser. The app files
 * no VAT form and gives no advice: nothing depends on this number.
 */

/** The yearly turnover line: ৳50 lakh. */
export const VAT_LINE_YEARLY: Poisha = 50_00_000 * 100;
/** From this share of the line on (basis points), the report says "near". */
export const VAT_NEAR_BP = 8000;

export interface MonthTurnover {
  /** "YYYY-MM", in the shop's time zone. */
  month: string;
  turnover: Poisha;
}

export interface TurnoverRow extends MonthTurnover {
  /** Turnover of the 12 months ending with this one. */
  last12: Poisha;
  /** The month's turnover as a share of a twelfth of the line, in basis points. */
  shareBp: number;
  /** The month is not over yet. */
  partial: boolean;
}

export interface TurnoverVsVat {
  /** The yearly line. */
  line: Poisha;
  /** A twelfth of it: what a month may average. */
  monthly: Poisha;
  /** Oldest first, up to and including this month. */
  rows: TurnoverRow[];
  /** The last 12 months, this one included. */
  last12: Poisha;
  /** `last12` as a share of the line, in basis points. */
  last12Bp: number;
  /** What is left to the line (0 once over it). */
  left: Poisha;
  /** This fiscal year so far (July to June). */
  fiscalYear: { from: string; to: string; turnover: Poisha };
  /**
   * A year at the average of the shop's full months (up to the last 12), or null before its first
   * full month. For a new shop, whose 12 months are not all there yet.
   */
  yearlyPace: Poisha | null;
  state: "below" | "near" | "over";
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM" moved by whole months. */
export function addMonths(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  const index = y * 12 + (m - 1) + by;
  return `${String(Math.floor(index / 12)).padStart(4, "0")}-${pad((((index % 12) + 12) % 12) + 1)}`;
}

/** First month the report needs turnover from, for `count` rows (each looks back 12 months). */
export const turnoverFrom = (today: string, count = 12) =>
  addMonths(today.slice(0, 7), -(count - 1) - 11);

/**
 * The report. `months` holds the shop's turnover by month (missing months are zero, several rows of
 * a month are added up, later than this month is ignored); `today` is the store's day.
 */
export function turnoverVsVat(input: {
  months: readonly MonthTurnover[];
  today: string;
  /** Rows shown (default 12). */
  count?: number;
  line?: Poisha;
}): TurnoverVsVat {
  const now = input.today.slice(0, 7);
  const line = input.line ?? VAT_LINE_YEARLY;
  const monthly = Math.round(line / 12);
  const byMonth = new Map<string, number>();
  for (const m of input.months)
    if (m.month <= now)
      byMonth.set(m.month, (byMonth.get(m.month) ?? 0) + m.turnover);
  const sum = (from: string, to: string) => {
    let total = 0;
    for (const [month, turnover] of byMonth)
      if (month >= from && month <= to) total += turnover;
    return total;
  };
  const share = (part: number, whole: number) =>
    whole > 0 ? Math.round((part * 10_000) / whole) : 0;

  const count = input.count ?? 12;
  const rows = Array.from({ length: count }, (_, i): TurnoverRow => {
    const month = addMonths(now, i - count + 1);
    const turnover = byMonth.get(month) ?? 0;
    return {
      month,
      turnover,
      last12: sum(addMonths(month, -11), month),
      shareBp: share(turnover, monthly),
      partial: month === now,
    };
  });

  const last12 = sum(addMonths(now, -11), now);
  const last12Bp = share(last12, line);

  const year = Number(now.slice(0, 4)) - (Number(now.slice(5)) < 7 ? 1 : 0);
  const fiscalFrom = `${year}-07`;

  // The pace: full months only, from the first one with sales (within the last 12).
  const lastFull = addMonths(now, -1);
  const windowFrom = addMonths(now, -12);
  const first = [...byMonth]
    .filter(([m, t]) => t !== 0 && m >= windowFrom && m <= lastFull)
    .map(([m]) => m)
    .sort()[0];
  let full = 0;
  if (first) for (let m = first; m <= lastFull; m = addMonths(m, 1)) full++;

  return {
    line,
    monthly,
    rows,
    last12,
    last12Bp,
    left: Math.max(0, line - last12),
    fiscalYear: {
      from: fiscalFrom,
      to: `${year + 1}-06`,
      turnover: sum(fiscalFrom, now),
    },
    yearlyPace: first ? Math.round((sum(first, lastFull) / full) * 12) : null,
    state: last12 > line ? "over" : last12Bp >= VAT_NEAR_BP ? "near" : "below",
  };
}
