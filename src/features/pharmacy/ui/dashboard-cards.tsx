"use client";

import {
  AlertTriangle,
  CalendarClock,
  CalendarX2,
  ClipboardCheck,
  ClipboardList,
  Flag,
  ShieldAlert,
  UserCog,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ComponentType } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { Skeleton } from "@/components/ui/skeleton";
import { useBatchReports, useShopToday } from "@/hooks/use-batches";
import { usePharmacyProfile } from "@/hooks/use-pharmacy";
import { useFormat } from "@/i18n/use-format";
import { addDays } from "@/lib/expiry";
import {
  licenceReminders,
  pharmacistChangeNotices,
} from "@/lib/licence-reminders";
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
      <div className="flex flex-col gap-2">
        <LicenceReminders today={today} />
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-3">
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
        </div>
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
    <div className="flex flex-col gap-2">
      <LicenceReminders today={today} />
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
    </div>
  );
}

/**
 * The licence countdown (drug licence, DNC) at 90 / 60 / 30 / 7 days and after expiry, and a
 * change of pharmacist to report to DGDA within 7 days (plan §11). From the shop's licences and
 * pharmacists (a synced setting), so it works offline too.
 */
function LicenceReminders({ today }: { today: string }) {
  const t = useTranslations("pharmacy.reminders");
  const f = useFormat();
  const profile = usePharmacyProfile();
  const licences = licenceReminders(profile, today);
  const changes = pharmacistChangeNotices(profile, today);
  if (licences.length === 0 && changes.length === 0) return null;
  const day = (ymd: string) => f.date(`${ymd}T12:00:00Z`);
  return (
    <ul className="flex flex-col gap-2" data-testid="pharmacy-reminders">
      {licences.map((r) => (
        <li key={r.licence}>
          <Link
            href="/pharmacy/profile"
            className={cn(
              "flex items-start gap-2 rounded-xl border p-3 text-sm transition-colors hover:bg-muted/40",
              r.stage === "expired" || r.stage === 7
                ? "border-rose-500/50 bg-rose-500/10"
                : "border-amber-500/50 bg-amber-500/10",
            )}
            data-testid={`licence-reminder-${r.licence}`}
          >
            <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              {r.stage === "expired"
                ? t("expired", {
                    licence: t(`licence.${r.licence}`),
                    date: day(r.expiry),
                  })
                : t("expiresIn", {
                    licence: t(`licence.${r.licence}`),
                    days: f.integer(r.daysLeft),
                    date: day(r.expiry),
                  })}
            </span>
          </Link>
        </li>
      ))}
      {changes.map((c) => (
        <li key={`${c.name}:${c.change}:${c.date}`}>
          <Link
            href="/pharmacy/profile"
            className="flex items-start gap-2 rounded-xl border border-amber-500/50 bg-amber-500/10 p-3 text-sm transition-colors hover:bg-muted/40"
            data-testid="pharmacist-change"
          >
            <UserCog className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              {t(c.change === "joined" ? "joined" : "left", {
                name: c.name,
                date: day(c.date),
              })}{" "}
              <span className="font-medium">
                {t("tellDgda", { date: day(c.reportBy) })}
              </span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
