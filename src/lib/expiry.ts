import { bnToEn } from "./numerals";

/**
 * Expiry dates of medicine batches. Pure, so the device, the server, `prepare` and the screens all
 * agree on what is expired. Dates are "YYYY-MM-DD" strings (they compare as text), and "today" is
 * always the STORE's day (its time zone and the server's clock), never the device's.
 */

/** The expiry of a batch that has none printed ("মেয়াদ লেখা নেই"): sorts after every real date. */
export const NO_EXPIRY = "9999-12-31";
/** Within this many days of its expiry a batch shows amber; it still sells. */
export const NEAR_EXPIRY_DAYS = 90;
/** A purchase whose expiry is closer than this shows amber ("স্বল্প মেয়াদ"); it still saves. */
export const SHORT_EXPIRY_AT_PURCHASE_DAYS = 180;
/** An expiry further ahead than this is a typing mistake. */
export const MAX_EXPIRY_YEARS_AHEAD = 15;

export type ExpiryError = "empty" | "format" | "month" | "day" | "tooFar";

export interface ParseExpiryOptions {
  /** An expiry MM/YY is the last day of the month; a manufacturing date MM/YY the first. */
  kind: "expiry" | "mfg";
  /** "Use before MM/YY": the last day of the month BEFORE (expiry only). */
  useBefore?: boolean;
  /** Today in the store ("YYYY-MM-DD"), for the "too far ahead" check; default: today in UTC. */
  today?: string;
}

const MONTHS: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  SEPT: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};
const FULL_MONTHS = [
  "JANUARY",
  "FEBRUARY",
  "MARCH",
  "APRIL",
  "MAY",
  "JUNE",
  "JULY",
  "AUGUST",
  "SEPTEMBER",
  "OCTOBER",
  "NOVEMBER",
  "DECEMBER",
];

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** Days in a month (1-12) of a year, leap years included. */
export const daysInMonth = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

const ymd = (year: number, month: number, day: number) =>
  `${pad(year, 4)}-${pad(month)}-${pad(day)}`;

const monthOfName = (name: string): number | null => {
  if (MONTHS[name] !== undefined) return MONTHS[name];
  const full = FULL_MONTHS.indexOf(name);
  return full === -1 ? null : full + 1;
};

const fullYear = (digits: string) =>
  digits.length === 2 ? 2000 + Number(digits) : Number(digits);

/** The year, month and (for a full date) day a cleaned-up date reads as, or null. */
function readDate(
  text: string,
): { year: number; month: number; day: number | null } | null {
  // A full date, day first (31/07/2027).
  let m = /^(\d{1,2})[\s/.-]+(\d{1,2})[\s/.-]+(\d{4})$/.exec(text);
  if (m) return { day: Number(m[1]), month: Number(m[2]), year: Number(m[3]) };
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (m) return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  m = /^(\d{4})[/.-](\d{1,2})$/.exec(text);
  if (m) return { year: Number(m[1]), month: Number(m[2]), day: null };
  // 07/27, 7/2027, 07-27, 07 2027; then 0727 and 072027.
  m =
    /^(\d{1,2})[\s/.-]+(\d{2}|\d{4})$/.exec(text) ??
    /^(\d{2})(\d{2}|\d{4})$/.exec(text);
  if (m) return { month: Number(m[1]), year: fullYear(m[2]), day: null };
  // JUL 27, JUL-2027, JULY 2027.
  m = /^([A-Z]{3,9})[\s/.,'-]*(\d{2}|\d{4})$/.exec(text);
  const named = m ? monthOfName(m[1]) : null;
  if (m && named !== null)
    return { month: named, year: fullYear(m[2]), day: null };
  return null;
}

/**
 * A printed expiry (or manufacturing) date as "YYYY-MM-DD", or why it cannot be read.
 * Accepts Bangla or ASCII digits and: 0727, 07/27, 7/2027, 07-27, 07 2027, 072027, JUL 27,
 * JUL-2027, EXP: JUL-27, 2027-07, and full dates 31/07/2027 (day first only) or 2027-07-31.
 * Two-digit years are 20YY. A month above 12, a day the month does not have, or a date more than
 * 15 years ahead is refused. An expiry month means its last day (02/28 → 2028-02-29), a
 * manufacturing month its first; "use before" means the last day of the month before.
 * Whether the date is in the past is the caller's question (see isExpired).
 */
export function parseExpiry(
  input: string,
  options: ParseExpiryOptions,
): string | { error: ExpiryError } {
  const text = bnToEn(input.normalize("NFKC"))
    .toUpperCase()
    .replace(
      /^\s*(EXPIRY\s*DATE|EXPIRY|EXP\s*DATE|EXPD|EXP|MFG\s*DATE|MFG|MFD|MANUFACTURED|USE\s+BEFORE|USE\s+BY|BEST\s+BEFORE|BB)\s*[.:]?\s*/,
      "",
    )
    .trim();
  if (text === "") return { error: "empty" };

  const parts = readDate(text);
  if (!parts) return { error: "format" };
  const { year, month, day } = parts;
  if (month < 1 || month > 12) return { error: "month" };
  if (year < 2000) return { error: "format" };
  if (day !== null && (day < 1 || day > daysInMonth(year, month)))
    return { error: "day" };

  let result: string;
  if (day !== null) {
    result = ymd(year, month, day);
    if (options.kind === "expiry" && options.useBefore)
      result = addDays(result, -1);
  } else if (options.kind === "mfg") result = ymd(year, month, 1);
  else if (options.useBefore) {
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;
    result = ymd(prevYear, prevMonth, daysInMonth(prevYear, prevMonth));
  } else result = ymd(year, month, daysInMonth(year, month));

  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const limit = `${pad(Number(today.slice(0, 4)) + MAX_EXPIRY_YEARS_AHEAD, 4)}${today.slice(4)}`;
  if (result > limit) return { error: "tooFar" };
  return result;
}

const dayMs = 86_400_000;
const utcOf = (date: string) =>
  Date.UTC(
    Number(date.slice(0, 4)),
    Number(date.slice(5, 7)) - 1,
    Number(date.slice(8, 10)),
  );

/** A "YYYY-MM-DD" date moved by whole days. */
export function addDays(date: string, days: number): string {
  return new Date(utcOf(date) + days * dayMs).toISOString().slice(0, 10);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Today in the store, "YYYY-MM-DD", in the shop's time zone (never the device's). `nowMs` is the
 * server's clock as best known: the caller passes `Date.now() + clockOffsetMs`.
 */
export function todayYmd(timeZone: string, nowMs: number): string {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]),
  );
  return `${pad(Number(parts.year), 4)}-${pad(Number(parts.month))}-${pad(Number(parts.day))}`;
}

/** Expired: the expiry day is over (a batch expiring today still sells until midnight). */
export const isExpired = (expiry: string, today: string) => expiry < today;

/**
 * Calendar days from today to the expiry: 0 on the day itself, negative once expired, Infinity
 * for a batch with no expiry. The same number everywhere (no hours, no time zones).
 */
export function daysLeft(expiry: string, today: string): number {
  if (expiry >= NO_EXPIRY) return Number.POSITIVE_INFINITY;
  return Math.round((utcOf(expiry) - utcOf(today)) / dayMs);
}

/** How a batch's expiry stands today: expired, near (≤ 90 days, amber), ok, or none printed. */
export function expiryState(
  expiry: string,
  today: string,
): "expired" | "near" | "ok" | "none" {
  if (expiry >= NO_EXPIRY) return "none";
  if (isExpired(expiry, today)) return "expired";
  return daysLeft(expiry, today) <= NEAR_EXPIRY_DAYS ? "near" : "ok";
}

/** An expiry as printed on the strip, "MM/YY" (ASCII digits); "" for no expiry. */
export function formatExpiry(date: string): string {
  if (!date || date >= NO_EXPIRY) return "";
  return `${date.slice(5, 7)}/${date.slice(2, 4)}`;
}

/** How far a device clock may fall behind the latest server time it has seen. */
export const CLOCK_BEHIND_LIMIT_MS = 60 * 60 * 1000;
/** How far a device clock may be from the server's. */
export const CLOCK_SKEW_LIMIT_MS = 24 * 60 * 60 * 1000;

/**
 * Why the device clock cannot be trusted for expiry, or null: it was turned back (it now reads more
 * than an hour before the latest server time this device has seen), or it is more than 24 hours
 * off the server's. `nowMs` is the device's own clock (`Date.now()`), `clockOffsetMs` the server
 * time minus the device time measured at the last sync, `lastServerTimeMs` the latest server time
 * seen (0 = never synced). Batch sales are refused while this is set ("ফোনের তারিখ/সময় ঠিক করুন").
 */
export function clockProblem(clock: {
  nowMs: number;
  lastServerTimeMs: number;
  clockOffsetMs: number;
}): "behind" | "skew" | null {
  const offset = Number.isFinite(clock.clockOffsetMs) ? clock.clockOffsetMs : 0;
  if (
    clock.lastServerTimeMs > 0 &&
    clock.nowMs + offset < clock.lastServerTimeMs - CLOCK_BEHIND_LIMIT_MS
  )
    return "behind";
  if (Math.abs(offset) > CLOCK_SKEW_LIMIT_MS) return "skew";
  return null;
}
