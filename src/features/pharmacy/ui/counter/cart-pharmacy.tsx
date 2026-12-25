"use client";

import { ArrowLeftRight, ClipboardPen, Percent } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { MoneyField } from "@/components/pos/money-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { usePharmacyPolicy } from "@/hooks/use-business-type";
import { usePackQty } from "@/hooks/use-units";
import { belowCost, billPercentShares, lineCapBp } from "@/lib/discount-cap";
import type { RxBlock } from "@/lib/rx";
import { shortOfCourse } from "@/lib/rx";
import { type CartLine, lineStockQty, useCart } from "@/stores/cart";
import { useCounterUi } from "@/stores/counter-ui";

/**
 * The pharmacy's parts of the cart (plan §8.3–§8.5): the inline "রোগী / ডাক্তার" field, what a line
 * says (its note, the course, selling at a loss, alternatives) and the bill's "% ছাড়" button. Loaded
 * only for a pharmacy.
 */

const EMPTY: RxBlock = { patient: { name: "" }, doctor: { name: "" } };

/** "রোগী / ডাক্তার": optional, two boxes that fill the bill's prescription (more in the Rx sheet). */
export function CartRxField({ disabled }: { disabled: boolean }) {
  const t = useTranslations("pharmacy.rx");
  const rx = useCart((s) => s.rx);
  const setRx = useCart((s) => s.setRx);
  const openRx = useCounterUi((s) => s.openRx);
  const [open, setOpen] = useState(false);
  const block = rx ?? EMPTY;
  const summary = [block.patient.name, block.doctor.name]
    .map((s) => s.trim())
    .filter(Boolean)
    .join(" · ");
  if (!open && !summary)
    return (
      <button
        type="button"
        className="inline-flex items-center gap-1.5 self-start text-xs font-medium text-primary hover:underline disabled:opacity-50"
        onClick={() => setOpen(true)}
        disabled={disabled}
        data-testid="cart-rx-open"
      >
        <ClipboardPen className="size-3.5" aria-hidden />
        {t("inline")}
      </button>
    );
  return (
    <div
      className="flex flex-col gap-1.5 rounded-lg border p-2"
      data-testid="cart-rx"
    >
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <ClipboardPen className="size-3.5" aria-hidden />
        <span className="flex-1">{t("inline")}</span>
        <button
          type="button"
          className="font-medium text-primary hover:underline"
          onClick={openRx}
          data-testid="cart-rx-more"
        >
          {t("more")}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        <Input
          aria-label={t("patientName")}
          placeholder={t("patientName")}
          value={block.patient.name}
          onChange={(e) =>
            setRx({
              ...block,
              patient: { ...block.patient, name: e.target.value },
            })
          }
          disabled={disabled}
          maxLength={120}
          className="h-8 text-sm"
          data-testid="cart-rx-patient"
        />
        <Input
          aria-label={t("doctorName")}
          placeholder={t("doctorName")}
          value={block.doctor.name}
          onChange={(e) =>
            setRx({
              ...block,
              doctor: { ...block.doctor, name: e.target.value },
            })
          }
          disabled={disabled}
          maxLength={120}
          className="h-8 text-sm"
          data-testid="cart-rx-doctor"
        />
      </div>
    </div>
  );
}

/**
 * Under a cart line: its note ("Napa-র বদলে"), the usual course when less is sold, "লসে বিক্রি"
 * (only for those who see purchase prices) and "বিকল্প" when stock runs short.
 */
export function LineExtras({
  line,
  short,
  disabled,
}: {
  line: CartLine;
  /** The cart wants more than the product has (the stock warning shows). */
  short: boolean;
  disabled: boolean;
}) {
  const t = useTranslations("pharmacy.counter");
  const { role } = useProfile();
  const medicine = useCounterUi((s) => s.medicines.get(line.productId));
  const openAlt = useCounterUi((s) => s.openAlt);
  const packQty = usePackQty();
  const course =
    medicine?.ph.rx === "antibiotic" &&
    shortOfCourse(lineStockQty(line), medicine.courseQty)
      ? medicine.courseQty
      : undefined;
  const loss = can(role, "purchasePrice.view") && belowCost(line);
  if (!line.lineNote && course === undefined && !loss && !(short && medicine))
    return null;
  return (
    <div className="mt-1 flex flex-col gap-0.5 text-xs">
      {line.lineNote ? (
        <p className="text-muted-foreground" data-testid="line-note">
          ({line.lineNote})
        </p>
      ) : null}
      {course !== undefined ? (
        <p className="text-amber-600" role="status" data-testid="line-course">
          {t("course", {
            qty: packQty((course ?? 0) * 1000, {
              unit: line.pack?.baseUnit ?? line.unit,
            }),
          })}
        </p>
      ) : null}
      {loss ? (
        <p
          className="font-medium text-destructive"
          role="status"
          data-testid="line-below-cost"
        >
          {t("belowCost")}
        </p>
      ) : null}
      {short && medicine ? (
        <button
          type="button"
          className="inline-flex items-center gap-1 self-start font-medium text-primary hover:underline disabled:opacity-50"
          onClick={() => openAlt(line.key)}
          disabled={disabled}
          data-testid="line-alternatives"
        >
          <ArrowLeftRight className="size-3" aria-hidden />
          {t("alternatives")}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The bill's "% ছাড়": the same share on every line that may take a discount, each within its own
 * limit (the product's, its company's). It is the cashier's discount (counted in their cap).
 */
export function BillPercentButton({ disabled }: { disabled: boolean }) {
  const t = useTranslations("pharmacy.counter");
  const lines = useCart((s) => s.lines);
  const setShares = useCart((s) => s.setLineShares);
  const medicines = useCounterUi((s) => s.medicines);
  const policy = usePharmacyPolicy();
  const [open, setOpen] = useState(false);
  const [bp, setBp] = useState<number | null>(null);

  function apply() {
    if (bp === null || bp > 10_000) return;
    const caps = lines.map((l) => ({
      capBp: lineCapBp(
        {
          maxDiscountBp: l.maxDiscountBp,
          companyId: medicines.get(l.productId)?.companyId,
        },
        policy,
      ),
    }));
    const shares = billPercentShares(caps, bp);
    setShares(
      // Never less than the clearance a line already has.
      lines.map((l, i) =>
        (l.clearanceBp ?? 0) > shares[i]
          ? { key: l.key, bp: l.clearanceBp ?? 0, source: "clearance" }
          : { key: l.key, bp: shares[i], source: "manual" },
      ),
    );
    setOpen(false);
    setBp(null);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={disabled || lines.length === 0}
          data-testid="bill-percent"
        >
          <Percent aria-hidden />
          {t("billPercent")}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-64" align="start">
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <p className="text-xs text-muted-foreground">
            {t("billPercentHint")}
          </p>
          <div className="flex items-center gap-2">
            <MoneyField
              aria-label={t("billPercent")}
              value={bp}
              onValue={setBp}
              className="h-8 w-20"
              autoFocus
              data-testid="bill-percent-value"
            />
            <span>%</span>
            <Button
              type="submit"
              size="sm"
              disabled={bp === null || bp > 10_000}
              data-testid="bill-percent-apply"
            >
              {t("apply")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
