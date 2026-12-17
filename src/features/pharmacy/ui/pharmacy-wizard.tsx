"use client";

import { Check, ClipboardList, Link2, X } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { catalogReady } from "../catalog/progress";
import { scheduleCatalogSync } from "../catalog/sync";
import { CatalogBanner, useCatalogStatus } from "./catalog-ui";
import { LinkProducts } from "./link-products";

/**
 * Retail → pharmacy (plan §3.3, spec 1C §4): right after the switch, the steps that make an
 * existing shop's data a pharmacy's — prices in taka with VAT inside (already checked by the
 * switch), the products linked to the medicine catalog (rebasing strips to tablets where needed),
 * and the stock on the shelf entered with batch and expiry. The catalog starts downloading here:
 * the login check only knew the shop as a grocery.
 */
export function PharmacyWizard({ onClose }: { onClose: () => void }) {
  const t = useTranslations("pharmacy.wizard");
  const progress = useCatalogStatus();
  const [linking, setLinking] = useState(false);
  const ready = catalogReady(progress);

  useEffect(() => {
    scheduleCatalogSync();
  }, []);

  const step = (
    n: number,
    title: string,
    body: string,
    done: boolean,
    action?: React.ReactNode,
  ) => (
    <li className="flex gap-3" data-testid={`wizard-step-${n}`}>
      <span
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-full border text-sm font-medium",
          done && "border-primary bg-primary text-primary-foreground",
        )}
      >
        {done ? <Check className="size-4" aria-hidden /> : n}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="font-medium">{title}</span>
        <span className="text-sm text-muted-foreground">{body}</span>
        {action}
      </span>
    </li>
  );

  return (
    <section
      className="flex flex-col gap-4 rounded-xl border border-primary/40 bg-card p-4"
      data-testid="pharmacy-wizard"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="font-semibold">{t("title")}</h3>
          <p className="text-sm text-muted-foreground">{t("intro")}</p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("close")}
          onClick={onClose}
        >
          <X aria-hidden />
        </Button>
      </div>
      <ol className="flex flex-col gap-4">
        {step(1, t("step1"), t("step1Body"), true)}
        {step(
          2,
          t("step2"),
          t("step2Body"),
          false,
          ready ? (
            linking ? null : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => setLinking(true)}
                data-testid="wizard-link"
              >
                <Link2 aria-hidden />
                {t("step2Action")}
              </Button>
            )
          ) : (
            <CatalogBanner />
          ),
        )}
        {step(
          3,
          t("step3"),
          t("step3Body"),
          false,
          <Button asChild size="sm" variant="outline" className="self-start">
            <Link
              href="/purchases/new?mode=opening"
              data-testid="wizard-opening"
            >
              <ClipboardList aria-hidden />
              {t("step3Action")}
            </Link>
          </Button>,
        )}
      </ol>
      {linking && ready ? <LinkProducts autoStart /> : null}
    </section>
  );
}
