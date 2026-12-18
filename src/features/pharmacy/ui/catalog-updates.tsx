"use client";

import { RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Button } from "@/components/ui/button";
import { useCommand } from "@/data/hooks";
import type { Product } from "@/db/local/types";
import { useFormat } from "@/i18n/use-format";
import { type CatalogBadge, useCatalogBadges } from "@/stores/catalog-badges";
import { acceptCatalogUpdate } from "../catalog/updates";
import { useCatalogUpdates } from "../catalog/use-updates";

/**
 * Catalog changes for medicines the shop stocks (plan §4.7): a new brand name or box count shows
 * "আপডেট আছে", which whoever may edit products accepts; a new strip size says to add it as a
 * separate product (accepting only hides the badge). Generic, company, form and the class are
 * read live and need nothing here.
 */

/** Puts the badges where the product list reads them (renders nothing). */
export function CatalogUpdatesFeeder() {
  const { role } = useProfile();
  const updates = useCatalogUpdates(can(role, "product.edit"));
  const setBadges = useCatalogBadges((s) => s.setBadges);
  useEffect(() => {
    const badges = new Map<string, CatalogBadge>();
    for (const [productId, u] of updates ?? [])
      badges.set(
        productId,
        u.stripSize && !u.brand && !u.box ? "stripSize" : "update",
      );
    setBadges(badges);
    return () => setBadges(new Map());
  }, [updates, setBadges]);
  return null;
}

/** On a medicine's page: what changed in the catalog, and "accept". */
export function CatalogUpdateCard({ product }: { product: Product }) {
  const t = useTranslations("pharmacy.updates");
  const f = useFormat();
  const { role } = useProfile();
  const run = useCommand();
  const refusal = useRefusalText();
  const canEdit = can(role, "product.edit");
  const updates = useCatalogUpdates(canEdit);
  const update = updates?.get(product.id);
  const [saving, setSaving] = useState(false);
  if (!update) return null;

  async function accept() {
    if (!update) return;
    setSaving(true);
    try {
      const { changes, pharmacy } = acceptCatalogUpdate(product, update);
      await run(
        "medicine.update",
        {
          id: product.id,
          ...(Object.keys(changes).length > 0 ? { changes } : {}),
          pharmacy,
        },
        { baseVersion: product.version },
      );
      toast.success(t("accepted"));
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="flex flex-col gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 p-3 text-sm"
      data-testid="catalog-update"
    >
      <p className="flex items-center gap-1.5 font-medium">
        <RefreshCw className="size-4" aria-hidden />
        {t("title")}
      </p>
      {update.brand ? (
        <p data-testid="catalog-update-brand">
          {t("brand", { name: update.catalogName || update.brand.to })}
        </p>
      ) : null}
      {update.box ? (
        <p data-testid="catalog-update-box">
          {t("box", {
            from: f.integer(update.box.from),
            to: f.integer(update.box.to),
          })}
        </p>
      ) : null}
      {update.stripSize ? (
        <p
          className="text-amber-800 dark:text-amber-300"
          data-testid="catalog-update-strip"
        >
          {t("stripSize", {
            from: f.integer(update.stripSize.from),
            to: f.integer(update.stripSize.to),
          })}
        </p>
      ) : null}
      {canEdit ? (
        <Button
          size="sm"
          className="self-start"
          disabled={saving}
          onClick={() => void accept()}
          data-testid="catalog-update-accept"
        >
          {update.brand || update.box ? t("accept") : t("dismiss")}
        </Button>
      ) : null}
    </div>
  );
}
