"use client";

import { Link2, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { Product } from "@/db/local/types";
import { RX_CLASSES, type RxClass, rxRank } from "@/lib/catalog";
import type { PharmacyChanges } from "@/schemas/medicine";
import type { CatalogHit } from "../catalog/search";
import { AddToShopSheet } from "./add-to-shop-sheet";
import {
  CatalogBanner,
  CatalogHitText,
  CustomBadge,
  SimilarNote,
  useCatalogSearch,
} from "./catalog-ui";
import { useLinkedCatalog, usePharmacyRecord } from "./medicine-records";

/** What the product form saves of a medicine's pharmacy record (null: nothing changed). */
export interface MedicineFormState {
  changes: PharmacyChanges | null;
  /** The product already has a pharmacy record. */
  hasRecord: boolean;
}

/**
 * "Catalog search first" on a pharmacy's new-product form (plan §15.1): most medicines are in the
 * catalog, so the form starts with a search; choosing one opens "add to my shop" (pack and MRP
 * confirmed there). The form below is for a medicine the catalog does not have (a custom one,
 * "তালিকায় নেই") or anything else the shop sells.
 */
export function CatalogFirst({
  onCreated,
}: {
  onCreated: (product: Product) => void;
}) {
  const t = useTranslations("pharmacy.medicine");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<CatalogHit | null>(null);
  const { ready, hits } = useCatalogSearch(query, { limit: 8 });
  return (
    <section
      className="flex flex-col gap-2 rounded-xl border border-primary/30 bg-primary/5 p-3"
      data-testid="catalog-first"
    >
      <p className="text-sm font-medium">{t("searchFirst")}</p>
      <div className="relative">
        <Search
          className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchFirst")}
          className="bg-background ps-9"
          inputMode="search"
          autoComplete="off"
          data-testid="catalog-first-search"
        />
      </div>
      {!ready ? <CatalogBanner /> : null}
      <SimilarNote hits={hits ?? []} />
      {hits && hits.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {hits.map((hit) => (
            <li key={hit.item.id}>
              <button
                type="button"
                onClick={() => setPicked(hit)}
                className="flex w-full items-center gap-3 rounded-lg border bg-background px-3 py-2 text-start hover:bg-muted/50"
                data-testid="catalog-first-hit"
              >
                <CatalogHitText hit={hit} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-xs text-muted-foreground">{t("customHint")}</p>
      <AddToShopSheet
        hit={picked}
        onClose={() => setPicked(null)}
        onDone={onCreated}
        quick={false}
      />
    </section>
  );
}

/**
 * A medicine's own fields on the product form: its class (only ever stricter than the catalog's),
 * cold chain and rack, and which catalog medicine it is (the link is changed on its page).
 */
export function MedicineFormFields({
  productId,
  onChange,
}: {
  productId?: string;
  onChange: (state: MedicineFormState) => void;
}) {
  const t = useTranslations("pharmacy.medicine");
  const tr = useTranslations("pharmacy.catalog.rx");
  const ids = { rx: useId(), shelf: useId(), cold: useId() };
  const ph = usePharmacyRecord(productId);
  const linked = useLinkedCatalog(ph?.catalogId);
  const catalogRx: RxClass = linked?.item.rx ?? "otc";
  const startRx: RxClass = ph?.rxClass ?? linked?.item.rx ?? "unknown";
  const startCold = ph?.coldChain ?? linked?.item.coldChain ?? false;
  const startShelf = ph?.shelf ?? "";

  const [rx, setRx] = useState<RxClass | null>(null);
  const [cold, setCold] = useState<boolean | null>(null);
  const [shelf, setShelf] = useState<string | null>(null);
  const shownRx = rx ?? startRx;
  const shownCold = cold ?? startCold;
  const shownShelf = shelf ?? startShelf;

  const changes = useMemo((): PharmacyChanges | null => {
    const out: PharmacyChanges = {};
    if (rx !== null && rx !== startRx) out.rxClass = rx;
    if (cold !== null && cold !== startCold) out.coldChain = cold;
    if (shelf !== null && shelf.trim() !== startShelf) out.shelf = shelf.trim();
    return Object.keys(out).length ? out : null;
  }, [rx, cold, shelf, startRx, startCold, startShelf]);

  const report = useRef(onChange);
  report.current = onChange;
  useEffect(() => {
    if (ph === undefined) return;
    report.current({ changes, hasRecord: !!ph });
  }, [changes, ph]);

  const choices = RX_CLASSES.filter((c) => rxRank(c) >= rxRank(catalogRx));

  return (
    <fieldset
      className="flex flex-col gap-3 rounded-xl border p-3"
      data-testid="medicine-fields"
    >
      <legend className="px-1 text-sm font-medium">{t("title")}</legend>
      {ph ? (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <Link2 className="size-4 text-muted-foreground" aria-hidden />
          {ph.catalogId ? (
            <span>
              {t("linkedTo")}: {linked?.name ?? t("notDownloaded")}
            </span>
          ) : (
            <CustomBadge />
          )}
        </p>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.rx} className="text-sm font-medium">
            {t("rxClass")}
          </label>
          <Select value={shownRx} onValueChange={(v) => setRx(v as RxClass)}>
            <SelectTrigger
              id={ids.rx}
              className="w-full"
              data-testid="medicine-rx"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((c) => (
                <SelectItem key={c} value={c}>
                  {tr(c)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {linked ? (
            <p className="text-xs text-muted-foreground">{t("rxStricter")}</p>
          ) : null}
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.shelf} className="text-sm font-medium">
            {t("shelf")}
          </label>
          <Input
            id={ids.shelf}
            value={shownShelf}
            onChange={(e) => setShelf(e.target.value)}
            maxLength={40}
            data-testid="medicine-shelf"
          />
        </div>
      </div>
      <label htmlFor={ids.cold} className="flex items-center gap-3 text-sm">
        <Switch
          id={ids.cold}
          checked={shownCold}
          onCheckedChange={setCold}
          data-testid="medicine-cold"
        />
        {t("coldChain")}
      </label>
    </fieldset>
  );
}
