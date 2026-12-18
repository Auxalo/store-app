"use client";

import { ClipboardPen } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useDataMode } from "@/data/mode-store";
import { usePharmacyPolicy } from "@/hooks/use-business-type";
import { usePackQty, useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { substituteNote } from "@/lib/alternatives";
import { lineDefaultBp, marginBp } from "@/lib/discount-cap";
import { useCart } from "@/stores/cart";
import { useCounterUi } from "@/stores/counter-ui";
import { usePreferences } from "@/stores/preferences";
import { type Alternative, loadAlternatives } from "./medicines";

/**
 * "বিকল্প (n)" (plan §8.1, Alt+A): other medicines in stock with the same generic, strength and
 * form, cheapest first, with their price (and margin for those who see purchase prices). Choosing
 * one puts it in the line's place, noted "Napa-র বদলে" (printed on the receipt).
 */
export function AlternativesSheet() {
  const t = useTranslations("pharmacy.counter");
  const f = useFormat();
  const { role } = useProfile();
  const { name: unitName } = useUnits();
  const packQty = usePackQty();
  const locale = usePreferences((s) => s.locale);
  const mode = useDataMode() === "online" ? "online" : "offline";
  const lineKey = useCounterUi((s) => s.altFor);
  const close = useCounterUi((s) => s.closeAlt);
  const openShortList = useCounterUi((s) => s.openShortList);
  const medicines = useCounterUi((s) => s.medicines);
  const customerBp = useCounterUi((s) => s.customerBp);
  const policy = usePharmacyPolicy();
  const line = useCart((s) => s.lines.find((l) => l.key === lineKey));
  const productId = line?.productId ?? null;
  const [found, setFound] = useState<{
    productId: string;
    alternatives: Alternative[];
  } | null>(null);
  const seesCost = can(role, "purchasePrice.view");

  useEffect(() => {
    if (!productId) return;
    let cancelled = false;
    loadAlternatives(productId, mode)
      .then(
        (r) =>
          !cancelled && setFound({ productId, alternatives: r.alternatives }),
      )
      .catch(() => !cancelled && setFound({ productId, alternatives: [] }));
    return () => {
      cancelled = true;
    };
  }, [productId, mode]);

  const list = found?.productId === productId ? found.alternatives : null;

  function choose(alt: Alternative) {
    if (!line) return;
    const cart = useCart.getState();
    const note = substituteNote(
      line.productName,
      locale === "bn" ? "bn" : "en",
    );
    const factor = alt.product.packs?.some((l) => l.base === line.factor)
      ? (line.factor ?? 1)
      : alt.factor;
    // The same count as the line, in the same unit when the alternative has it.
    const qty =
      factor === (line.factor ?? 1)
        ? line.qty
        : Math.max(1000, Math.round((line.qty * (line.factor ?? 1)) / factor));
    const share = lineDefaultBp(
      policy,
      { maxDiscountBp: alt.product.maxDiscountBp },
      customerBp,
    );
    cart.removeLine(line.key);
    cart.addProduct(alt.product, qty, {
      factor,
      discountBp: share.bp,
      lineNote: note,
    });
    close();
  }

  return (
    <ResponsiveDialog
      open={lineKey !== null}
      onOpenChange={(o) => !o && close()}
      title={
        list
          ? t("alternativesCount", { n: f.integer(list.length) })
          : t("alternatives")
      }
      description={
        line ? t("alternativesFor", { name: line.productName }) : undefined
      }
    >
      <div className="flex flex-col gap-2" data-testid="alternatives">
        {list === null ? (
          <>
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </>
        ) : list.length === 0 ? (
          <p
            className="py-4 text-center text-sm text-muted-foreground"
            data-testid="alternatives-none"
          >
            {t("noAlternatives")}
          </p>
        ) : (
          <ul className="flex max-h-[50dvh] flex-col gap-1.5 overflow-y-auto">
            {list.map((alt) => {
              const margin =
                seesCost && alt.cost !== undefined && alt.cost > 0
                  ? marginBp(alt.price, alt.cost)
                  : null;
              return (
                <li key={alt.productId}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-lg border p-2 text-start text-sm hover:bg-muted/50"
                    onClick={() => choose(alt)}
                    data-testid="alternative"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">
                        {alt.name}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {t("inStock", {
                          qty: packQty(alt.sellable, {
                            unit: alt.product.unit,
                            packs: alt.product.packs?.filter((l) => l.base > 1),
                          }),
                        })}
                      </span>
                    </span>
                    <span className="shrink-0 text-end">
                      <span className="block font-semibold">
                        {f.money(alt.price)}
                        <span className="text-xs font-normal text-muted-foreground">
                          {" "}
                          /{" "}
                          {unitName(
                            alt.product.packs?.find(
                              (l) => l.base === alt.factor,
                            )?.unit ?? alt.product.unit,
                          )}
                        </span>
                      </span>
                      {margin !== null ? (
                        <span
                          className="block text-xs text-muted-foreground"
                          data-testid="alternative-margin"
                        >
                          {t("margin", { value: f.number(margin / 100) })}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {line ? (
          // "কোথাও নেই": no alternative will do; the customer's ask goes on the short list.
          <Button
            variant={list?.length === 0 ? "default" : "outline"}
            onClick={() => {
              const cart = useCart.getState();
              openShortList({
                name: line.productName,
                productId: line.productId,
                companyId: medicines.get(line.productId)?.companyId ?? null,
                customerId: cart.customerId,
                customerName: cart.customerName,
              });
            }}
            data-testid="alternatives-nowhere"
          >
            <ClipboardPen aria-hidden />
            {t("nowhere")}
          </Button>
        ) : null}
        <Button variant="outline" onClick={close}>
          {t("close")}
        </Button>
      </div>
    </ResponsiveDialog>
  );
}
