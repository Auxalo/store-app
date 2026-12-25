"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useFormat } from "@/i18n/use-format";
import { download, toCsv } from "@/lib/export";
import type { TurnoverVsVat } from "@/lib/turnover-vat";

/**
 * "Turnover vs VAT lines" (plan §1.2, §10): the shop's turnover next to the ৳50 lakh a year line,
 * for information only. A tab of the registers screen, so it prints on A4 and exports as CSV there.
 */

const cell = "px-2 py-1 align-top";
const number = `${cell} text-end tabular-nums`;

/** "2026-12" as "Dec 2026", in the app's language and digits. */
function useMonthName(): (month: string) => string {
  const { tag } = useFormat();
  return useCallback(
    (month) =>
      new Intl.DateTimeFormat(tag, {
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }).format(new Date(`${month}-15T00:00:00Z`)),
    [tag],
  );
}

function Fact({
  label,
  value,
  sub,
  testId,
}: {
  label: string;
  value: string;
  sub?: string;
  testId?: string;
}) {
  return (
    <div className="rounded-lg border p-2 text-sm" data-testid={testId}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-semibold tabular-nums">{value}</dd>
      {sub ? <dd className="text-xs text-muted-foreground">{sub}</dd> : null}
    </div>
  );
}

export function TurnoverTable({
  report,
}: {
  report: TurnoverVsVat | undefined;
}) {
  const t = useTranslations("pharmacy.turnover");
  const f = useFormat();
  const month = useMonthName();
  if (!report)
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  const share = (bp: number) => f.percent(Math.round(bp / 10) / 10);
  return (
    <div className="flex flex-col gap-3" data-testid="turnover-report">
      <p className="text-sm">{t("intro")}</p>
      <Badge
        variant={
          report.state === "over"
            ? "destructive"
            : report.state === "near"
              ? "outline"
              : "secondary"
        }
        data-testid="turnover-state"
        data-state={report.state}
      >
        {t(report.state)}
      </Badge>
      <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Fact
          label={t("last12")}
          value={f.money(report.last12)}
          sub={t("ofLine", {
            pct: share(report.last12Bp),
            line: f.money(report.line),
          })}
          testId="turnover-last12"
        />
        <Fact label={t("left")} value={f.money(report.left)} />
        <Fact
          label={t("fiscalYear")}
          value={f.money(report.fiscalYear.turnover)}
          sub={t("fiscalFrom", { month: month(report.fiscalYear.from) })}
        />
        <Fact
          label={t("pace")}
          value={report.yearlyPace === null ? "—" : f.money(report.yearlyPace)}
          sub={report.yearlyPace === null ? t("paceNone") : t("paceHint")}
        />
      </dl>
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm" data-testid="register-table">
          <thead className="bg-muted/50 text-xs text-muted-foreground">
            <tr>
              <th className="px-2 py-1.5 text-start">{t("month")}</th>
              <th className="px-2 py-1.5 text-end">{t("turnover")}</th>
              <th className="px-2 py-1.5 text-end">
                {t("share", {
                  amount: f.money(Math.round(report.monthly / 100) * 100),
                })}
              </th>
              <th className="px-2 py-1.5 text-end">{t("rolling")}</th>
            </tr>
          </thead>
          <tbody>
            {/* Newest first: the month people look for. */}
            {[...report.rows].reverse().map((r) => (
              <tr
                key={r.month}
                className="border-t"
                data-testid="turnover-row"
                data-month={r.month}
              >
                <td className={cell}>
                  {month(r.month)}
                  {r.partial ? (
                    <span className="text-xs text-muted-foreground">
                      {" "}
                      ({t("partial")})
                    </span>
                  ) : null}
                </td>
                <td className={number}>{f.money(r.turnover)}</td>
                <td className={number}>{share(r.shareBp)}</td>
                <td className={number}>{f.money(r.last12)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">{t("how")}</p>
    </div>
  );
}

export function exportTurnover(
  report: TurnoverVsVat,
  t: (k: string) => string,
) {
  // Plain column names: the amounts in the screen's headings would be split by the commas.
  const headers = ["month", "turnover", "rolling"].map(t);
  download(
    `turnover-${report.rows.at(-1)?.month ?? ""}.csv`,
    toCsv(
      report.rows.map((r) =>
        Object.fromEntries(
          [r.month, r.turnover / 100, r.last12 / 100].map((v, i) => [
            headers[i],
            v,
          ]),
        ),
      ),
      headers,
    ),
    "text/csv",
  );
}
