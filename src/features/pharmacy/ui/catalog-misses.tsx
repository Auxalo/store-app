"use client";

import { Eraser } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useFormat } from "@/i18n/use-format";
import { CATALOG_MISS_LOG_MAX } from "@/lib/catalog-miss-log";
import { getCatalogDb } from "../catalog/db";
import { clearCatalogMisses } from "../catalog/miss-log";
import { useCatalogMisses } from "../catalog/use-miss-log";

const FIRST = 15;

/** The medicine searches that found nothing on this device, newest first (catalog page). */
export function CatalogMisses() {
  const t = useTranslations("pharmacy.catalog");
  const f = useFormat();
  const misses = useCatalogMisses();
  const [all, setAll] = useState(false);
  if (!misses) return null;

  async function clear() {
    try {
      await clearCatalogMisses(getCatalogDb());
      toast.success(t("missCleared"));
    } catch {
      toast.error(t("removeFailed"));
    }
  }

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border bg-card p-4"
      data-testid="catalog-misses"
    >
      <div>
        <h3 className="font-medium">{t("missTitle")}</h3>
        <p className="text-sm text-muted-foreground">
          {t("missIntro", { n: f.integer(CATALOG_MISS_LOG_MAX) })}
        </p>
      </div>
      {misses.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("missEmpty")}</p>
      ) : (
        <>
          <ul className="divide-y text-sm">
            {(all ? misses : misses.slice(0, FIRST)).map((m) => (
              <li
                key={m.q}
                className="flex items-baseline gap-3 py-1.5"
                data-testid="catalog-miss"
              >
                <span className="min-w-0 flex-1 truncate font-medium">
                  {m.q}
                </span>
                {m.n > 1 ? (
                  <span className="shrink-0 text-xs">
                    {t("missCount", { n: f.integer(m.n) })}
                  </span>
                ) : null}
                <span className="shrink-0 text-xs text-muted-foreground">
                  {f.dateTime(m.at)}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            {!all && misses.length > FIRST ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAll(true)}
              >
                {t("missAll", { n: f.integer(misses.length) })}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void clear()}
              data-testid="catalog-misses-clear"
            >
              <Eraser aria-hidden />
              {t("missClear")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
