"use client";

import { ArrowLeft, Check, Clock } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useSetting } from "@/hooks/use-setting";
import { createFormat } from "@/lib/format";
import { TIME_ZONE_SETTING_KEY, TIME_ZONES, timeZoneOf } from "@/lib/time-zone";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/stores/preferences";

/**
 * The clock the shop runs on: receipt times, the sales list, reports and "today". Nothing saved
 * changes, a sale keeps the moment it happened and is shown in this time. Only the owner changes it.
 */
export function TimeZoneScreen() {
  const t = useTranslations("customize.timeZone");
  const tn = useTranslations("common");
  const tp = useTranslations("products");
  const { role } = useProfile();
  const locale = usePreferences((s) => s.locale);
  const numerals = usePreferences((s) => s.numerals);
  const setting = useSetting<string>(TIME_ZONE_SETTING_KEY, "");
  const current = timeZoneOf(setting.value);
  const [saving, setSaving] = useState(false);
  const mayChange = can(role, "settings.manage");
  const now = Date.now();

  if (!can(role, "product.edit")) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {tp("noAccess")}
      </p>
    );
  }

  async function choose(id: string) {
    if (!mayChange || id === current) return;
    setSaving(true);
    try {
      await setting.set(id);
      toast.success(t("saved"));
    } catch {
      toast.error(tn("somethingWrong"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <Link
        href="/customize"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
        {tn("back")}
      </Link>
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>

      <ul className="flex flex-col gap-2" data-testid="time-zone-list">
        {TIME_ZONES.map((z) => {
          const clock = createFormat({ locale, numerals, timeZone: z.id });
          const selected = z.id === current;
          return (
            <li key={z.id}>
              <button
                type="button"
                disabled={!mayChange || saving}
                aria-pressed={selected}
                onClick={() => void choose(z.id)}
                data-testid={`time-zone-${z.id}`}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl border bg-card p-4 text-start transition-colors",
                  mayChange && "hover:bg-muted/40",
                  selected && "border-primary bg-primary/5",
                )}
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                  <Clock className="size-5" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">
                    {locale === "bn" ? z.nameBn : z.nameEn}
                  </span>
                  <span className="block text-sm text-muted-foreground">
                    {t("now")}: {clock.time(now)}
                  </span>
                </span>
                {selected ? (
                  <Check className="size-5 shrink-0 text-primary" aria-hidden />
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>

      <p className="rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground">
        {t("note")}
      </p>
      {mayChange ? null : (
        <p className="text-sm text-muted-foreground">{t("ownerOnly")}</p>
      )}
    </div>
  );
}
