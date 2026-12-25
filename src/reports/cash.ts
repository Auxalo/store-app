import { BUILTIN_METHOD_CODES } from "@/lib/payment-methods";
import { returnSplit } from "@/lib/refund";
import { type DayRange, dayKey } from "./compute";

/**
 * The cash drawer's day, and money in and out over any days: what came in and went out, by payment
 * method, and what should be in the drawer now. ONE function over plain records, used by the device
 * and by the server, so they cannot disagree (see src/sync/__tests__/cash-drawer.test.ts and
 * src/reports/__tests__/money-flow.test.ts). The day of a movement is the day it was made, in the
 * shop's time zone. A sale, payment or expense that is cancelled later is counted back on the day it
 * was cancelled, so earlier days never change (and one made and cancelled in the same days nets to
 * nothing).
 */

export interface CashSale {
  paid: number;
  paymentMethod: string;
  status?: string;
  createdAt: string;
  voidedAt?: string | null;
}
export interface CashPayment {
  partyType: "customer" | "supplier";
  amount: number;
  method: string;
  status?: string;
  createdAt: string;
  voidedAt?: string | null;
}
export interface CashExpense {
  amount: number;
  method: string;
  status?: string;
  createdAt: string;
  /** An expense has no cancel date: when it is cancelled, this moves. */
  updatedAt: string;
}
export interface CashPurchase {
  paid: number;
  paymentMethod: string;
  status?: string;
  createdAt: string;
  voidedAt?: string | null;
}
export interface CashReturn {
  /**
   * "settlement": money a company gave later for a company return (plan §9.3). Its `cashBack` came
   * IN by its own `method`, and counts back out on the day the settlement is cancelled.
   */
  kind: "sale" | "purchase" | "settlement";
  total: number;
  cashBack?: number;
  credited?: number;
  /** "later": a company return, which moved no money itself (its settlements do). */
  settlement?: "cash" | "credit" | "later";
  createdAt: string;
  status?: string;
  voidedAt?: string | null;
  /** How the bill it came from was paid: a refund moves money the same way (missing means cash). */
  method?: string;
}

export interface CashInputs {
  /** Created in the day, or cancelled in it. */
  sales: CashSale[];
  payments: CashPayment[];
  expenses: CashExpense[];
  purchases: CashPurchase[];
  returns: CashReturn[];
}

export interface CashFlow {
  /** Cash sales (less cash sales cancelled today). */
  sales: number;
  /** Dues collected from customers in cash (less those cancelled today). */
  customerPayments: number;
  /** Cash that suppliers gave back on purchase returns (at once, or settling a company return). */
  supplierRefunds: number;
  /** Cash handed back to customers on returns. */
  customerRefunds: number;
  /** Purchases paid in cash. */
  purchases: number;
  /** Suppliers paid in cash (less those cancelled today). */
  supplierPayments: number;
  /** Expenses paid in cash (less those cancelled today). */
  expenses: number;
  totalIn: number;
  totalOut: number;
}

export interface CashEntryRow {
  id: string;
  day: string;
  amount: number;
  kind: "open" | "correct";
  note: string;
  byName: string;
  createdAt: string;
}

export interface CashReport {
  day: string;
  /** Today's entries, oldest first: the opening, then any corrections. */
  entries: CashEntryRow[];
  /** The day's figure (its latest entry), or null while nobody has set it. */
  opening: number | null;
  flow: CashFlow;
  /** opening (0 while not set) + in − out. */
  expected: number;
  /** The days before, newest first, with the opening each ended up with. */
  history: Array<{ day: string; opening: number; entries: number }>;
}

const isCash = (method: string) => method === "cash";

/**
 * A return has no payment method of its own: its cash moved the way the bill it came from was
 * paid (a bKash sale refunded counts as bKash going out). The bill's method is looked up by the
 * loaders and put on the return here; a return whose bill is gone (or that never had one) counts as
 * cash. Two exceptions: a company return's settlement says itself how its money came, and the
 * return of an exchange is paid out in cash however its bill was paid, because its new sale is taken
 * in cash for the whole of it (src/stores/cart.ts setExchange): the drawer moves by the difference.
 */
export function returnsWithMethod<
  R extends {
    kind: "sale" | "purchase" | "settlement";
    refId: string;
    method?: string;
    exchangeSaleId?: string | null;
  },
>(
  returns: R[],
  saleMethods: Map<string, string>,
  purchaseMethods: Map<string, string>,
): Array<R & { method: string }> {
  return returns.map((r) => ({
    ...r,
    method:
      (r.kind === "settlement"
        ? r.method
        : r.kind === "purchase"
          ? purchaseMethods.get(r.refId)
          : r.exchangeSaleId
            ? "cash"
            : saleMethods.get(r.refId)) ?? "cash",
  }));
}

/** What came in and went out for the days of `range`, counting only the methods `wanted` says yes to. */
function flowFor(
  range: DayRange,
  timeZone: string,
  input: CashInputs,
  isWanted: (method: string) => boolean,
): CashFlow {
  const on = (iso: string | null | undefined) => {
    if (!iso) return false;
    const day = dayKey(iso, timeZone);
    return day >= range.from && day <= range.to;
  };

  let sales = 0;
  for (const s of input.sales) {
    if (!isWanted(s.paymentMethod)) continue;
    if (on(s.createdAt)) sales += s.paid;
    if (s.status === "voided" && on(s.voidedAt)) sales -= s.paid;
  }
  let customerPayments = 0;
  let supplierPayments = 0;
  for (const p of input.payments) {
    if (!isWanted(p.method)) continue;
    const net =
      (on(p.createdAt) ? p.amount : 0) -
      (p.status === "voided" && on(p.voidedAt) ? p.amount : 0);
    if (p.partyType === "customer") customerPayments += net;
    else supplierPayments += net;
  }
  let expenses = 0;
  for (const e of input.expenses) {
    if (!isWanted(e.method)) continue;
    if (on(e.createdAt)) expenses += e.amount;
    if (e.status === "voided" && on(e.updatedAt)) expenses -= e.amount;
  }
  let purchases = 0;
  for (const p of input.purchases) {
    if (!isWanted(p.paymentMethod)) continue;
    if (on(p.createdAt)) purchases += p.paid;
    if (p.status === "voided" && on(p.voidedAt)) purchases -= p.paid;
  }
  let customerRefunds = 0;
  let supplierRefunds = 0;
  for (const r of input.returns) {
    if (!isWanted(r.method ?? "cash")) continue;
    const cash =
      (on(r.createdAt) ? 1 : 0) -
      (r.status === "voided" && on(r.voidedAt) ? 1 : 0);
    if (cash === 0) continue;
    const amount = cash * returnSplit(r).cashBack;
    if (r.kind === "sale") customerRefunds += amount;
    else supplierRefunds += amount;
  }

  const totalIn = sales + customerPayments + supplierRefunds;
  const totalOut = customerRefunds + purchases + supplierPayments + expenses;
  return {
    sales,
    customerPayments,
    supplierRefunds,
    customerRefunds,
    purchases,
    supplierPayments,
    expenses,
    totalIn,
    totalOut,
  };
}

/** The cash side of one day: what the drawer card counts. */
export function cashFlow(
  day: string,
  timeZone: string,
  input: CashInputs,
): CashFlow {
  return flowFor({ from: day, to: day }, timeZone, input, isCash);
}

/** Money in and out over days: the total, and each payment method on its own. */
export interface MoneyFlow {
  all: CashFlow;
  methods: Record<string, CashFlow>;
}

export function moneyFlow(
  range: DayRange,
  timeZone: string,
  input: CashInputs,
): MoneyFlow {
  // The built-in methods always get a figure; so does any other method that appears in the books
  // (a shop's own, or one it has since hidden).
  const codes = new Set<string>(BUILTIN_METHOD_CODES);
  for (const row of input.sales) codes.add(row.paymentMethod);
  for (const row of input.purchases) codes.add(row.paymentMethod);
  for (const row of input.payments) codes.add(row.method);
  for (const row of input.expenses) codes.add(row.method);
  for (const row of input.returns) if (row.method) codes.add(row.method);
  const methods: Record<string, CashFlow> = {};
  for (const method of codes)
    methods[method] = flowFor(range, timeZone, input, (m) => m === method);
  return { all: flowFor(range, timeZone, input, () => true), methods };
}

/** How many earlier days the drawer log shows (the card would overflow with more). */
export const DRAWER_HISTORY_DAYS = 7;

const daysBefore = (day: string, n: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
};

/** The day's figure and log from the entries of the last days (any order). */
export function buildCash(
  day: string,
  timeZone: string,
  input: CashInputs,
  recentEntries: CashEntryRow[],
): CashReport {
  const byTime = (a: CashEntryRow, b: CashEntryRow) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  const today = recentEntries.filter((e) => e.day === day).sort(byTime);
  const opening = today.length > 0 ? today[today.length - 1].amount : null;
  const flow = cashFlow(day, timeZone, input);

  const days = new Map<string, CashEntryRow[]>();
  const oldest = daysBefore(day, DRAWER_HISTORY_DAYS);
  for (const e of recentEntries) {
    if (e.day === day || e.day < oldest) continue;
    days.set(e.day, [...(days.get(e.day) ?? []), e]);
  }
  const history = [...days.entries()]
    .map(([d, rows]) => {
      const sorted = rows.sort(byTime);
      return {
        day: d,
        opening: sorted[sorted.length - 1].amount,
        entries: sorted.length,
      };
    })
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));

  return {
    day,
    entries: today,
    opening,
    flow,
    expected: (opening ?? 0) + flow.totalIn - flow.totalOut,
    history,
  };
}
