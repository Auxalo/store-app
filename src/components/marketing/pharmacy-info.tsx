"use client";

import {
  BookOpenCheck,
  CalendarClock,
  ClipboardList,
  Pill,
  WifiOff,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { LanguageSwitch } from "@/components/layout/language-switch";
import { BrandLogo } from "@/components/shared/brand-logo";
import { DeveloperLinks } from "@/components/shared/developer-links";
import { Button } from "@/components/ui/button";
import { PHARMACY_BRAND } from "@/config/brand";
import { usePreferences } from "@/stores/preferences";

const POINTS = [
  { key: "stock", icon: Pill },
  { key: "expiry", icon: CalendarClock },
  { key: "catalog", icon: BookOpenCheck },
  { key: "registers", icon: ClipboardList },
  { key: "offline", icon: WifiOff },
] as const;

/** The pharmacy app in short, for someone who has not opened a shop yet (/pharmacy-info). */
export function PharmacyInfo() {
  const t = useTranslations("pharmacyInfo");
  const bangla = usePreferences((s) => s.locale) === "bn";
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-3xl flex-col px-4 pb-[env(safe-area-inset-bottom)]">
      <header className="flex items-center justify-between py-3">
        <span className="flex items-center gap-2 font-semibold">
          <BrandLogo size={32} className="size-8" />
          {bangla ? PHARMACY_BRAND.nameBn : PHARMACY_BRAND.name}
        </span>
        <LanguageSwitch />
      </header>
      <main className="flex flex-1 flex-col gap-8 py-8">
        <div className="flex flex-col gap-3">
          <h1 className="text-3xl font-semibold text-balance">{t("title")}</h1>
          <p className="text-muted-foreground">{t("subtitle")}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button asChild size="lg">
              <Link href="/login">{t("signIn")}</Link>
            </Button>
            <Button asChild size="lg" variant="outline">
              <Link href="/signup">{t("createShop")}</Link>
            </Button>
          </div>
        </div>
        <ul className="divide-y border-y">
          {POINTS.map(({ key, icon: Icon }) => (
            <li key={key} className="flex items-start gap-3 py-4">
              <Icon
                className="mt-0.5 size-5 shrink-0 text-primary"
                aria-hidden
              />
              <div>
                <h2 className="font-medium">{t(`${key}Title`)}</h2>
                <p className="text-sm text-muted-foreground">
                  {t(`${key}Body`)}
                </p>
              </div>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">{t("note")}</p>
      </main>
      <footer className="py-4">
        <DeveloperLinks centered />
      </footer>
    </div>
  );
}
