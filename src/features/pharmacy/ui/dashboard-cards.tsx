"use client";

import {
  AlertTriangle,
  CalendarClock,
  CalendarX2,
  ClipboardCheck,
  ClipboardList,
  Flag,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ComponentType } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { Skeleton } from "@/components/ui/skeleton";
import { useBatchReports, useShopToday } from "@/hooks/use-batches";
import { useFormat } from "@/i18n/use-format";
import { addDays } from "@/lib/expiry";
import { cn } from "@/lib/utils";
import {
  EXPIRY_CHECK_EVERY_DAYS,
  usePharmacyCheck,
} from "@/stores/pharmacy-check";

interface CardSpec {
  key: string;
  icon: ComponentType<{ className?: string }>;
  title: string;
  value: string;
  sub?: string;
  href: string;
  tone: "ok" | "warn" | "bad";
}

/**
 * The pharmacy's cards on the dashboard: what expires within 30 days, expired stock still on the
 * shelf, stock problems, medicines whose opening stock is still to enter, flagged sales (owner) and
 * the weekly expiry check. Loaded only for a pharmacy.
 */
export function PharmacyDashboardCards() {
  const t = useTranslations("pharmacy.dashboard");
  const f = useFormat();
  const { role } = useProfile();
  const today = useShopToday();
  const lastCheck = usePharmacyCheck((s) => s.lastCheck);
  const reports = useBatchReports();
  const owner = can(role, "settings.manage");
  if (!reports)
    return (
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-3">
        <Skeleton className="h-20" />
        <Skeleton className="h-20" />
      </div>
    );

  const expired = reports.expiry.find((b) => b.key === "expired");
  // A week since the last weekly check (or never done on this device).
  const checkDue =
    !lastCheck || addDays(lastCheck, EXPIRY_CHECK_EVERY_DAYS) <= today;
  const exceptions = reports.exceptions?.length ?? 0;
  const cards: CardSpec[] = [
    {
      key: "soon",
      icon: CalendarClock,
      title: t("soon"),
      value: f.integer(reports.expiringSoon.count),
      sub:
        reports.expiringSoon.worth.mrp > 0
          ? f.money(reports.expiringSoon.worth.mrp)
          : undefined,
      href: "/pharmacy/expiry",
      tone: reports.expiringSoon.count > 0 ? "warn" : "ok",
    },
    {
      key: "expired",
      icon: CalendarX2,
      title: t("expired"),
      value: f.integer(expired?.count ?? 0),
      sub:
        expired && expired.worth.mrp > 0
          ? f.money(expired.worth.mrp)
          : undefined,
      href: "/pharmacy/expiry",
      tone: (expired?.count ?? 0) > 0 ? "bad" : "ok",
    },
    {
      key: "problems",
      icon: AlertTriangle,
      title: t("problems"),
      value: f.integer(reports.problems.problems.length),
      href: "/pharmacy/expiry",
      tone: reports.problems.problems.length > 0 ? "bad" : "ok",
    },
  ];
  if (reports.problems.uncounted > 0)
    cards.push({
      key: "uncounted",
      icon: ClipboardList,
      title: t("uncounted"),
      value: f.integer(reports.problems.uncounted),
      href: "/purchases/new?mode=opening",
      tone: "warn",
    });
  if (owner)
    cards.push({
      key: "exceptions",
      icon: Flag,
      title: t("exceptions"),
      value: f.integer(exceptions),
      href: "/pharmacy/expiry",
      tone: exceptions > 0 ? "warn" : "ok",
    });
  cards.push({
    key: "check",
    icon: ClipboardCheck,
    title: t("check"),
    value: checkDue ? t("checkDue") : t("checkDone"),
    sub: lastCheck
      ? t("lastCheck", { date: f.date(`${lastCheck}T12:00:00Z`) })
      : undefined,
    href: "/pharmacy/expiry",
    tone: checkDue ? "warn" : "ok",
  });

  return (
    <div
      className="grid grid-cols-2 gap-2 lg:grid-cols-3"
      data-testid="pharmacy-cards"
    >
      {cards.map((card) => (
        <Link
          key={card.key}
          href={card.href}
          className={cn(
            "flex flex-col gap-1 rounded-xl border border-l-4 bg-card p-3 transition-colors hover:bg-muted/40",
            card.tone === "bad"
              ? "border-l-rose-500"
              : card.tone === "warn"
                ? "border-l-amber-500"
                : "border-l-emerald-500",
          )}
          data-testid={`pharmacy-card-${card.key}`}
        >
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <card.icon className="size-3.5" aria-hidden />
            {card.title}
          </span>
          <span className="text-xl font-bold tabular-nums">{card.value}</span>
          {card.sub ? (
            <span className="text-xs text-muted-foreground">{card.sub}</span>
          ) : null}
        </Link>
      ))}
    </div>
  );
}
