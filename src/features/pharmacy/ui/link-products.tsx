"use client";

import { ArrowRight, Link2, Loader2, Repeat, Search } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Button } from "@/components/ui/button";
import { useCommand } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import type { Product } from "@/db/local/types";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { catalogMatchKey, medicineMatchKey } from "@/lib/catalog-tokens";
import { getCatalogDb } from "../catalog/db";
import {
  type CatalogHit,
  findCatalogItems,
  withDetails,
} from "../catalog/search";
import { CatalogHitText } from "./catalog-ui";
import { hitUnit, linkProduct } from "./link-dialog";
import { loadAllPharmacy, loadAllProducts } from "./medicine-records";
import { RebaseDialog } from "./rebase-dialog";

interface Match {
  product: Product;
  hit: CatalogHit;
  /** Same brand, strength and form; else "likely" (the product's name says less). */
  exact: boolean;
  /** The catalog counts it in another unit: linking needs a rebase. */
  unitMismatch: boolean;
}

/** Products the shop could link: active, not replaced, not linked yet. */
async function unlinkedProducts(mode: "online" | "offline") {
  const [products, records] = await Promise.all([
    loadAllProducts(mode),
    loadAllPharmacy(mode),
  ]);
  const linked = new Set(
    records.filter((r) => r.catalogId && !r.deletedAt).map((r) => r.productId),
  );
  return products.filter(
    (p) =>
      !p.deletedAt &&
      p.isActive !== false &&
      !p.replacedBy &&
      !linked.has(p.id),
  );
}

/**
 * The catalog medicine a shop product is, by its name: the same brand, strength and form
 * (src/lib/catalog-tokens.ts medicineMatchKey), else the only result whose words cover every word
 * of the name (it has a strength in it). Offered, never applied unseen.
 */
export async function matchProduct(
  product: Pick<Product, "name">,
): Promise<{ hit: CatalogHit; exact: boolean } | null> {
  const key = medicineMatchKey(product.name);
  if (!key) return null;
  const db = getCatalogDb();
  const items = await findCatalogItems(db, product.name, { limit: 6 });
  if (items.length === 0) return null;
  const hits = await withDetails(db, items);
  const keyOf = (h: CatalogHit) =>
    catalogMatchKey({
      brand: h.item.brand,
      strength: h.item.strength,
      formAbbr: h.form?.abbr,
    });
  const exact = hits.find((h) => keyOf(h) === key);
  if (exact) return { hit: exact, exact: true };
  if (!/\d/.test(key)) return null;
  const words = key.split(" ");
  const covering = hits.filter((h) => {
    const have = new Set(keyOf(h).split(" "));
    return words.every((w) => have.has(w));
  });
  return covering.length === 1 ? { hit: covering[0], exact: false } : null;
}

/**
 * "Link my products" (plan §16 Phase 1C): the shop's products matched to catalog medicines by
 * brand + strength + form. Each match is linked with one tap (`medicine.update`); one the catalog
 * counts in another unit (the shop sold strips, the catalog counts tablets) goes through the
 * rebase flow. Used by the catalog page and the retail → pharmacy wizard.
 */
export function LinkProducts({
  autoStart = false,
}: {
  /** Start looking for matches at once (the wizard's "find matches" opened it). */
  autoStart?: boolean;
} = {}) {
  const t = useTranslations("pharmacy.link");
  const f = useFormat();
  const units = useUnits();
  const mode = useDataMode();
  const run = useCommand();
  const refusal = useRefusalText();
  const [scan, setScan] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [matches, setMatches] = useState<Match[] | null>(null);
  const [unmatched, setUnmatched] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [rebasing, setRebasing] = useState<Match | null>(null);
  const started = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when opened to start at once
  useEffect(() => {
    if (!autoStart || started.current) return;
    started.current = true;
    void find();
  }, [autoStart]);

  async function find() {
    setMatches(null);
    setScan({ done: 0, total: 0 });
    try {
      const products = await unlinkedProducts(
        mode === "online" ? "online" : "offline",
      );
      setScan({ done: 0, total: products.length });
      const found: Match[] = [];
      let missed = 0;
      for (let i = 0; i < products.length; i++) {
        const product = products[i];
        const m = await matchProduct(product).catch(() => null);
        if (m)
          found.push({
            product,
            hit: m.hit,
            exact: m.exact,
            unitMismatch: hitUnit(m.hit) !== product.unit,
          });
        else missed++;
        if (i % 20 === 19) setScan({ done: i + 1, total: products.length });
      }
      found.sort(
        (a, b) =>
          Number(b.exact) - Number(a.exact) ||
          a.product.name.localeCompare(b.product.name),
      );
      setMatches(found);
      setUnmatched(missed);
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setScan(null);
    }
  }

  const drop = (productId: string) =>
    setMatches((ms) => ms?.filter((m) => m.product.id !== productId) ?? null);

  async function link(m: Match) {
    setBusy(m.product.id);
    try {
      await linkProduct(run, m.product, m.hit);
      drop(m.product.id);
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setBusy(null);
    }
  }

  async function linkAll() {
    const ready = (matches ?? []).filter((m) => m.exact && !m.unitMismatch);
    setBusy("all");
    let done = 0;
    for (const m of ready) {
      try {
        await linkProduct(run, m.product, m.hit);
        drop(m.product.id);
        done++;
      } catch (error) {
        toast.error(refusal(error));
        break;
      }
    }
    setBusy(null);
    if (done) toast.success(t("linkedN", { n: f.integer(done) }));
  }

  const ready = (matches ?? []).filter((m) => m.exact && !m.unitMismatch);

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border bg-card p-4"
      data-testid="link-products"
    >
      <div>
        <h3 className="font-medium">{t("title")}</h3>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant={matches ? "outline" : "default"}
          disabled={!!scan || !!busy}
          onClick={() => void find()}
          data-testid="link-find"
        >
          {scan ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <Search aria-hidden />
          )}
          {scan && scan.total > 0
            ? t("scanning", {
                done: f.integer(scan.done),
                total: f.integer(scan.total),
              })
            : t("find")}
        </Button>
        {ready.length > 1 ? (
          <Button
            type="button"
            disabled={!!busy}
            onClick={() => void linkAll()}
            data-testid="link-all"
          >
            {busy === "all" ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : (
              <Link2 aria-hidden />
            )}
            {t("linkAll", { n: f.integer(ready.length) })}
          </Button>
        ) : null}
      </div>

      {matches && matches.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="link-none">
          {t("none")}
        </p>
      ) : null}
      {matches && matches.length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="link-matches">
          {matches.map((m) => (
            <li
              key={m.product.id}
              className="flex flex-col gap-2 rounded-lg border p-2.5 sm:flex-row sm:items-center"
              data-testid="link-match"
            >
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex items-center gap-2 text-sm">
                  <Link
                    href={`/products/view?id=${m.product.id}`}
                    className="truncate font-medium hover:underline"
                  >
                    {m.product.name}
                  </Link>
                  <ArrowRight
                    className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180"
                    aria-hidden
                  />
                  {m.exact ? null : (
                    <span className="shrink-0 rounded-full bg-muted px-1.5 text-[10px]">
                      {t("likely")}
                    </span>
                  )}
                </span>
                <CatalogHitText hit={m.hit} />
                {m.unitMismatch ? (
                  <span className="text-xs text-amber-700 dark:text-amber-400">
                    {t("unitMismatch", {
                      old: units.name(m.product.unit),
                      unit: units.name(hitUnit(m.hit)),
                    })}
                  </span>
                ) : null}
              </span>
              <span className="flex shrink-0 gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!!busy}
                  onClick={() => drop(m.product.id)}
                >
                  {t("skip")}
                </Button>
                {m.unitMismatch ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!!busy}
                    onClick={() => setRebasing(m)}
                    data-testid="link-match-rebase"
                  >
                    <Repeat aria-hidden />
                    {t("changeUnit")}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    disabled={!!busy}
                    onClick={() => void link(m)}
                    data-testid="link-match-save"
                  >
                    {busy === m.product.id ? (
                      <Loader2 className="animate-spin" aria-hidden />
                    ) : (
                      <Link2 aria-hidden />
                    )}
                    {t("link")}
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {matches && unmatched > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("unmatched", { n: f.integer(unmatched) })}
        </p>
      ) : null}

      <RebaseDialog
        product={rebasing?.product ?? null}
        hit={rebasing?.hit}
        onClose={() => setRebasing(null)}
        onDone={() => rebasing && drop(rebasing.product.id)}
      />
    </section>
  );
}
