import {
  type MonthTurnover,
  type TurnoverVsVat,
  turnoverFrom,
  turnoverVsVat,
} from "@/lib/turnover-vat";
import { type DayRange, dayKey } from "./compute";

/**
 * Turnover by month for "Turnover vs VAT lines" (plan §1.2, §10, Phase 5; information only),
 * assembled from plain records: the device (turnover-local.ts) and the server hand the same records
 * to {@link turnoverMonths}, so both give the same months. What the months mean next to the line is
 * src/lib/turnover-vat.ts.
 *
 * Turnover is the summary report's net sales (src/reports/compute.ts): what active sales came to,
 * less what customers returned, each on the shop's day it happened.
 */

/** The online answer (`GET /api/reports/turnover`), and what the device works out itself. */
export interface TurnoverReport {
  /** The shop's day it was asked on. */
  today: string;
  /** Months with any turnover, oldest first. */
  months: MonthTurnover[];
}

/** What the report reads of a sale. */
export interface TurnoverSale {
  id: string;
  status: string;
  deletedAt?: string | null;
  createdAt: string;
  total: number;
}

/** What it reads of a return. */
export interface TurnoverReturn {
  kind: string;
  status?: string;
  refId: string;
  createdAt: string;
  total: number;
}

/** The days the report reads, for the shop's day `today`: 23 months, so every row has its 12. */
export const turnoverDays = (today: string): DayRange => ({
  from: `${turnoverFrom(today)}-01`,
  to: today,
});

/** The sales returned in the period that are not among its sales (their status is needed too). */
export const olderSaleIds = (
  sales: ReadonlyArray<Pick<TurnoverSale, "id">>,
  returns: ReadonlyArray<Pick<TurnoverReturn, "kind" | "refId">>,
): string[] => {
  const have = new Set(sales.map((s) => s.id));
  return [
    ...new Set(
      returns
        .filter((r) => r.kind === "sale" && !have.has(r.refId))
        .map((r) => r.refId),
    ),
  ];
};

/**
 * Turnover by month from the period's sales and returns. `older`: the sales of
 * {@link olderSaleIds}. A cancelled sale counts for nothing, and neither do its returns.
 */
export function turnoverMonths(input: {
  sales: readonly TurnoverSale[];
  returns: readonly TurnoverReturn[];
  older?: ReadonlyArray<Pick<TurnoverSale, "id" | "status">>;
  timeZone?: string;
}): MonthTurnover[] {
  const months = new Map<string, number>();
  const add = (at: string, amount: number) => {
    const month = dayKey(at, input.timeZone).slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + amount);
  };
  const status = new Map<string, string>();
  for (const s of input.older ?? []) status.set(s.id, s.status);
  for (const s of input.sales) {
    status.set(s.id, s.status);
    if (s.status === "active" && !s.deletedAt) add(s.createdAt, s.total);
  }
  for (const r of input.returns) {
    if (r.kind !== "sale" || r.status === "voided") continue;
    if ((status.get(r.refId) ?? "active") !== "active") continue;
    add(r.createdAt, -r.total);
  }
  return [...months]
    .map(([month, turnover]) => ({ month, turnover }))
    .sort((a, b) => (a.month < b.month ? -1 : 1));
}

/** The report as shown: the months next to the line. */
export const turnoverView = (report: TurnoverReport): TurnoverVsVat =>
  turnoverVsVat({ months: report.months, today: report.today });
