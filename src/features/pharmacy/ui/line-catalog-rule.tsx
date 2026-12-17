"use client";

import { Ban, Info, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useProductsOf } from "@/hooks/use-batches";
import { BannedOkDialog } from "./banned-ok-dialog";
import { useCounterRule, usePharmacyRecord } from "./medicine-records";

/**
 * What the catalog says about a cart line's medicine (plan §4.7): banned ⇒ "নিষিদ্ধ ওষুধ", the sale
 * is refused (the owner can say "যাচাই করেছি, বৈধ"); recalled batches are skipped by the
 * allocation (a note says so); suspended / retired ⇒ an info line, the sale goes on. Nothing for a
 * medicine the catalog has no word about.
 */
export function LineCatalogRule({ productId }: { productId: string }) {
  const t = useTranslations("pharmacy.medicine");
  const ts = useTranslations("pharmacy.catalog.status");
  const { role } = useProfile();
  const ph = usePharmacyRecord(productId);
  const { rule, item, version } = useCounterRule(ph);
  const [asking, setAsking] = useState(false);
  const products = useProductsOf(rule === "banned" ? [productId] : []);
  const product = products?.get(productId);

  if (rule === "ok" || !item) return null;
  if (rule === "info")
    return (
      <p
        className="mt-1 flex items-center gap-1 text-xs text-muted-foreground"
        data-testid="line-catalog-info"
      >
        <Info className="size-3 shrink-0" aria-hidden />
        {ts(item.status)}
      </p>
    );
  if (rule === "recalledBatches")
    return (
      <p
        className="mt-1 flex items-center gap-1 text-xs text-amber-600"
        data-testid="line-recalled"
      >
        <Info className="size-3 shrink-0" aria-hidden />
        {t("recalledLine")}
      </p>
    );
  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-2 text-xs text-destructive"
      role="alert"
      data-testid="line-banned"
    >
      <Ban className="size-3 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 font-medium">{t("bannedLine")}</span>
      {can(role, "settings.manage") && product ? (
        <>
          <button
            type="button"
            className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
            onClick={() => setAsking(true)}
            data-testid="line-banned-ok"
          >
            <ShieldCheck className="size-3" aria-hidden />
            {t("bannedOk")}
          </button>
          <BannedOkDialog
            product={product}
            catalogVersion={version}
            open={asking}
            onClose={() => setAsking(false)}
          />
        </>
      ) : null}
    </div>
  );
}
