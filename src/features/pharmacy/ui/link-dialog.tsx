"use client";

import { Link2, Loader2, Repeat, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCommand } from "@/data/hooks";
import type { Product } from "@/db/local/types";
import { useUnits } from "@/hooks/use-units";
import { medicineDraft } from "../catalog/facts";
import type { CatalogHit } from "../catalog/search";
import {
  CatalogBanner,
  CatalogHitText,
  SimilarNote,
  useCatalogSearch,
} from "./catalog-ui";

/** The unit a catalog medicine is counted in (its form's base unit). */
export const hitUnit = (hit: CatalogHit) =>
  (hit.form?.base ?? medicineDraft(hit).unit) as Product["unit"];

/**
 * Links one shop product to a catalog medicine (`medicine.update` with its keys): the product then
 * reads its generic, company and class from the catalog. When the catalog counts it in another
 * unit (the shop counted strips, the catalog tablets), the unit is changed first (rebase).
 */
export async function linkProduct(
  run: ReturnType<typeof useCommand>,
  product: Product,
  hit: CatalogHit,
) {
  const draft = medicineDraft(hit);
  await run(
    "medicine.update",
    {
      id: product.id,
      ...(product.aliases ? {} : { changes: { aliases: draft.aliases } }),
      pharmacy: { ...draft.pharmacy },
    },
    { baseVersion: product.version },
  );
}

export function LinkDialog({
  product,
  open,
  onClose,
  onRebase,
}: {
  product: Product;
  open: boolean;
  onClose: () => void;
  /** The catalog counts it in another unit: change the unit (rebase) to link. */
  onRebase: (hit: CatalogHit) => void;
}) {
  const t = useTranslations("pharmacy.link");
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("dialogTitle")}
      description={product.name}
      wide
    >
      {open ? (
        <LinkSearch product={product} onClose={onClose} onRebase={onRebase} />
      ) : null}
    </ResponsiveDialog>
  );
}

function LinkSearch({
  product,
  onClose,
  onRebase,
}: {
  product: Product;
  onClose: () => void;
  onRebase: (hit: CatalogHit) => void;
}) {
  const t = useTranslations("pharmacy.link");
  const units = useUnits();
  const run = useCommand();
  const refusal = useRefusalText();
  const [query, setQuery] = useState(product.name);
  const [chosen, setChosen] = useState<CatalogHit | null>(null);
  const [saving, setSaving] = useState(false);
  const { ready, hits } = useCatalogSearch(query, { limit: 15 });
  const mismatch = chosen ? hitUnit(chosen) !== product.unit : false;

  async function link(hit: CatalogHit) {
    setSaving(true);
    try {
      await linkProduct(run, product, hit);
      toast.success(t("linked"));
      onClose();
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-3" data-testid="link-dialog">
      <div className="relative">
        <Search
          className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setChosen(null);
          }}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchPlaceholder")}
          className="ps-9"
          autoFocus
          inputMode="search"
          data-testid="link-search"
        />
      </div>
      {!ready ? <CatalogBanner /> : null}
      {ready && hits?.length === 0 ? (
        <p className="py-3 text-center text-sm text-muted-foreground">
          {t("noHits")}
        </p>
      ) : null}
      <SimilarNote hits={hits ?? []} />
      <ul className="flex max-h-[45dvh] flex-col gap-1.5 overflow-y-auto">
        {(hits ?? []).map((hit) => (
          <li key={hit.item.id}>
            <button
              type="button"
              onClick={() => setChosen(hit)}
              className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-start hover:bg-muted/50 ${chosen?.item.id === hit.item.id ? "border-primary bg-primary/5" : ""}`}
              data-testid="link-hit"
            >
              <CatalogHitText hit={hit} />
            </button>
          </li>
        ))}
      </ul>
      {chosen ? (
        <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
          {mismatch ? (
            <p className="text-amber-700 dark:text-amber-400">
              {t("unitMismatch", {
                old: units.name(product.unit),
                unit: units.name(hitUnit(chosen)),
              })}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            {mismatch ? (
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                onClick={() => void link(chosen)}
                data-testid="link-keep-unit"
              >
                {t("keepUnit")}
              </Button>
            ) : null}
            {mismatch ? (
              <Button
                type="button"
                disabled={saving}
                onClick={() => {
                  onRebase(chosen);
                  onClose();
                }}
                data-testid="link-rebase"
              >
                <Repeat aria-hidden />
                {t("changeUnit")}
              </Button>
            ) : (
              <Button
                type="button"
                disabled={saving}
                onClick={() => void link(chosen)}
                data-testid="link-save"
              >
                {saving ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <Link2 aria-hidden />
                )}
                {t("link")}
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
