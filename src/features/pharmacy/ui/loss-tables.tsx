"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Skeleton } from "@/components/ui/skeleton";
import { useExpiryText } from "@/hooks/use-batches";
import { useFormat } from "@/i18n/use-format";
import { formatExpiry } from "@/lib/expiry";
import { download, toCsv } from "@/lib/export";
import type { LossRow } from "@/lib/loss-register";
import { cn } from "@/lib/utils";
import type { InspectionReport, LossReport } from "@/reports/losses";

/**
 * The expired / damaged register and the inspection list "মেয়াদ শেষ — কোম্পানি ফেরতের জন্য আলাদা
 * রাখা" (plan §10; §12 row 104), as tables that print on A4 and export as CSV.
 */

const cell = "px-2 py-1 align-top";

/** A loss's reason in words: a write-off's, a company return's or a discarded return's. */
export function useLossReason(): (
  row: Pick<LossRow, "kind" | "reason">,
) => string {
  const t = useTranslations("pharmacy");
  return (row) => {
    if (!row.reason) return "";
    const key =
      row.kind === "writeOff"
        ? `batches.writeOffReasons.${row.reason}`
        : row.kind === "companyReturn"
          ? `companyReturns.reasons.${row.reason}`
          : `losses.discard.${row.reason}`;
    return t.has(key as never) ? t(key as never) : row.reason;
  };
}

function Loading() {
  return (
    <div className="flex flex-col gap-2" aria-busy="true">
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-full" />
    </div>
  );
}

function Grid({
  head,
  children,
}: {
  head: string[];
  children: React.ReactNode;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm" data-testid="register-table">
        <thead className="bg-muted/50 text-xs text-muted-foreground">
          <tr>
            {head.map((h) => (
              <th key={h} className="whitespace-nowrap px-2 py-1.5 text-start">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function LossTable({
  report,
  people,
}: {
  report: LossReport | undefined;
  people: (id: string) => string;
}) {
  const t = useTranslations("pharmacy.losses");
  const f = useFormat();
  const expiryText = useExpiryText();
  const reason = useLossReason();
  if (!report) return <Loading />;
  if (report.rows.length === 0)
    return (
      <p
        className="py-6 text-center text-sm text-muted-foreground"
        data-testid="register-empty"
      >
        {t("empty")}
      </p>
    );
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid gap-2 sm:grid-cols-3">
        {(["writeOff", "discard", "companyReturn"] as const).map((kind) => (
          <div
            key={kind}
            className="rounded-lg border p-2 text-sm"
            data-testid={`loss-total-${kind}`}
          >
            <dt className="text-xs text-muted-foreground">
              {t(`kind.${kind}`)} ({f.integer(report.totals[kind].count)})
            </dt>
            <dd className="font-semibold">
              {f.money(report.totals[kind].value)}
            </dd>
          </div>
        ))}
      </dl>
      <Grid
        head={[
          t("col.serial"),
          t("col.date"),
          t("col.kind"),
          t("col.medicine"),
          t("col.batch"),
          t("col.expiry"),
          t("col.qty"),
          t("col.value"),
          t("col.reason"),
          t("col.ref"),
          t("col.by"),
        ]}
      >
        {report.rows.map((r) => (
          <tr key={r.id} className="border-t" data-testid="loss-row">
            <td className={cell}>{f.integer(r.serial)}</td>
            <td className={cn(cell, "whitespace-nowrap")}>
              {f.dateTime(r.date)}
            </td>
            <td className={cell}>{t(`kind.${r.kind}`)}</td>
            <td className={cell}>{r.productName}</td>
            <td className={cn(cell, "font-mono text-xs")}>{r.batchNo}</td>
            <td className={cell}>{r.expiry ? expiryText(r.expiry) : ""}</td>
            <td className={cell}>{f.qty(r.qtyBase)}</td>
            <td className={cn(cell, "whitespace-nowrap")}>
              {f.money(r.value)}
            </td>
            <td className={cell}>{reason(r)}</td>
            <td className={cell}>
              {r.kind === "companyReturn" ? (
                <Link
                  href={`/pharmacy/returns/view?id=${encodeURIComponent(r.refId)}`}
                  className="hover:underline"
                >
                  {r.refNo}
                </Link>
              ) : (
                r.refNo
              )}
            </td>
            <td className={cell}>{people(r.by)}</td>
          </tr>
        ))}
      </Grid>
    </div>
  );
}

export function InspectionTable({
  report,
}: {
  report: InspectionReport | undefined;
}) {
  const t = useTranslations("pharmacy.losses");
  const tb = useTranslations("pharmacy.batches");
  const f = useFormat();
  const expiryText = useExpiryText();
  if (!report) return <Loading />;
  if (report.rows.length === 0)
    return (
      <p
        className="py-6 text-center text-sm text-muted-foreground"
        data-testid="register-empty"
      >
        {t("inspectionEmpty")}
      </p>
    );
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium" data-testid="inspection-title">
        {t("inspectionTitle")} · {f.date(`${report.today}T12:00:00Z`)}
      </p>
      <Grid
        head={[
          t("col.serial"),
          t("col.medicine"),
          t("col.batch"),
          t("col.expiry"),
          t("col.qty"),
          t("col.state"),
          t("col.setAsideOn"),
        ]}
      >
        {report.rows.map((r, i) => (
          <tr key={r.batchId} className="border-t" data-testid="inspection-row">
            <td className={cell}>{f.integer(i + 1)}</td>
            <td className={cell}>{r.productName}</td>
            <td className={cn(cell, "font-mono text-xs")}>{r.batchNo}</td>
            <td className={cell}>{expiryText(r.expiry)}</td>
            <td className={cell}>{f.qty(r.qtyBase)}</td>
            <td className={cell}>
              {[
                r.expired ? tb("expired") : "",
                r.status !== "active" ? tb(`status.${r.status}` as never) : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </td>
            <td className={cell}>
              {r.quarantinedAt
                ? r.quarantinedAt.length > 10
                  ? f.date(r.quarantinedAt)
                  : f.date(`${r.quarantinedAt}T12:00:00Z`)
                : "—"}
            </td>
          </tr>
        ))}
      </Grid>
      <p className="mt-10 hidden text-sm print:block">
        {t("sign")}: ____________________
      </p>
    </div>
  );
}

type Say = (key: string) => string;
const csv = (name: string, headers: string[], rows: unknown[][]) =>
  download(
    name,
    toCsv(
      rows.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i]]))),
      headers,
    ),
    "text/csv",
  );

export function exportLosses(
  report: LossReport,
  days: { from: string; to: string },
  t: Say,
  reason: (row: LossRow) => string,
  people: (id: string) => string,
) {
  csv(
    `losses-${days.from}_${days.to}.csv`,
    [
      "serial",
      "date",
      "kind",
      "medicine",
      "batch",
      "expiry",
      "qty",
      "value",
      "reason",
      "ref",
      "by",
    ].map((k) => t(`col.${k}`)),
    report.rows.map((r) => [
      r.serial,
      r.date,
      t(`kind.${r.kind}`),
      r.productName,
      r.batchNo,
      formatExpiry(r.expiry),
      r.qtyBase / 1000,
      r.value / 100,
      reason(r),
      r.refNo,
      people(r.by),
    ]),
  );
}

export function exportInspection(
  report: InspectionReport,
  t: Say,
  status: (status: string) => string,
) {
  csv(
    `inspection-${report.today}.csv`,
    ["serial", "medicine", "batch", "expiry", "qty", "state", "setAsideOn"].map(
      (k) => t(`col.${k}`),
    ),
    report.rows.map((r, i) => [
      i + 1,
      r.productName,
      r.batchNo,
      formatExpiry(r.expiry),
      r.qtyBase / 1000,
      [
        r.expired ? status("expired") : "",
        r.status !== "active" ? status(`status.${r.status}`) : "",
      ]
        .filter(Boolean)
        .join(" / "),
      r.quarantinedAt ?? "",
    ]),
  );
}
