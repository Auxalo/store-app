"use client";

import { useTranslations } from "next-intl";
import type { StoreProfile } from "@/components/settings/settings-screen";
import type { Sale, SaleItem } from "@/db/local/types";
import { usePaymentMethods } from "@/hooks/use-payment-methods";
import { useSetting } from "@/hooks/use-setting";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { PAPER } from "@/lib/print/paper";
import { itemCount, saleStanding } from "@/lib/sale-math";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/stores/preferences";

const NO_PROFILE: StoreProfile = { name: "", address: "", phone: "" };

interface ReceiptProps {
  sale: Sale;
  items: SaleItem[];
  storeName: string;
}

/**
 * The receipt, in the current language. Works offline (it only reads the device database) and
 * prints on thermal paper (58/80 mm) or A4: everything else on the page is hidden when printing.
 */
export function Receipt({ sale, items, storeName }: ReceiptProps) {
  const t = useTranslations("receipt");
  const tu = useUnits().name;
  const tp = usePaymentMethods().name;
  const f = useFormat();
  const paper = usePreferences((s) => s.receiptPaper);
  const size = PAPER[paper];
  const profile = useSetting<StoreProfile>("store.profile", NO_PROFILE).value;
  const footer = useSetting<string>("receipt.footer", "").value;
  const itemName = (i: SaleItem) => i.productName;

  return (
    <div
      id="print-receipt"
      className={cn(
        "mx-auto w-full bg-white p-3 font-mono text-black",
        size.width,
        size.text,
      )}
    >
      <style media="print">{size.pageCss}</style>

      <div className="text-center">
        <p className="text-base font-bold">{profile.name || storeName}</p>
        {profile.address ? <p>{profile.address}</p> : null}
        {profile.phone ? <p>{profile.phone}</p> : null}
        {sale.status === "voided" ? (
          <p className="mt-1 border border-black px-1 font-bold">
            {t("cancelled")}
          </p>
        ) : null}
      </div>

      <div className="my-2 border-y border-dashed border-black py-1">
        <p>
          {t("invoice")}: <span className="font-bold">{sale.invoiceNo}</span>
        </p>
        <p>
          {t("date")}: {f.dateTime(sale.createdAt)}
        </p>
        {sale.customerName ? (
          <p>
            {t("customer")}: {sale.customerName}
          </p>
        ) : null}
        <p data-testid="receipt-item-count">
          {t("itemCount")}: {f.integer(itemCount(items))}
        </p>
      </div>

      <table className="w-full">
        <thead>
          <tr className="border-b border-black text-start">
            <th className="py-0.5 text-start font-semibold">{t("item")}</th>
            <th className="py-0.5 text-end font-semibold">{t("qty")}</th>
            <th className="py-0.5 text-end font-semibold">{t("amount")}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id} className="align-top">
              <td className="py-0.5 pe-1">
                <div>{itemName(item)}</div>
                <div className="opacity-70">
                  {f.money(item.unitPrice)}
                  {item.discount > 0 ? ` − ${f.money(item.discount)}` : ""}
                </div>
              </td>
              <td className="whitespace-nowrap py-0.5 text-end">
                {f.qty(item.qty)} {tu(item.unit)}
              </td>
              <td className="whitespace-nowrap py-0.5 text-end">
                {f.money(item.lineTotal, "always")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-2 space-y-0.5 border-t border-dashed border-black pt-1">
        <Line label={t("subtotal")} value={f.money(sale.subtotal, "always")} />
        {sale.discount > 0 ? (
          <Line
            label={t("discount")}
            value={`− ${f.money(sale.discount, "always")}`}
          />
        ) : null}
        {sale.taxInclusive === false
          ? (sale.taxes ?? []).map((x) => (
              <Line
                key={`${x.name}${x.rate}`}
                label={`${x.name} ${f.number(x.rate / 100)}%`}
                value={f.money(x.tax, "always")}
                testId="receipt-tax"
              />
            ))
          : null}
        <Line label={t("total")} value={f.money(sale.total, "always")} bold />
        {sale.taxInclusive !== false
          ? (sale.taxes ?? []).map((x) => (
              <Line
                key={`${x.name}${x.rate}`}
                label={`${x.name} ${f.number(x.rate / 100)}% (${t("taxBase")} ${f.money(x.base, "always")})`}
                value={f.money(x.tax, "always")}
                testId="receipt-tax"
              />
            ))
          : null}
        {(sale.creditUsed ?? 0) > 0 ? (
          <Line
            label={t("paidFromCredit")}
            value={f.money(sale.creditUsed ?? 0, "always")}
          />
        ) : null}
        {(sale.tendered ?? 0) > sale.paid ? (
          <Line
            label={t("received")}
            value={f.money(sale.tendered ?? 0, "always")}
          />
        ) : null}
        <Line label={t("paid")} value={f.money(sale.paid, "always")} />
        {(sale.toAccount ?? 0) > 0 ? (
          <Line
            label={t("toAccount")}
            value={f.money(sale.toAccount ?? 0, "always")}
          />
        ) : null}
        {(sale.tendered ?? 0) - sale.paid - (sale.toAccount ?? 0) > 0 ? (
          <Line
            label={t("change")}
            value={f.money(
              (sale.tendered ?? 0) - sale.paid - (sale.toAccount ?? 0),
              "always",
            )}
          />
        ) : null}
        {sale.due > 0 ? (
          <Line label={t("due")} value={f.money(sale.due, "always")} bold />
        ) : null}
        <Line label={t("method")} value={tp(sale.paymentMethod)} />
        {/* Where the customer stands after this bill: what they owed before, the total now, or what they hold ahead. */}
        {sale.customerId ? <Standing sale={sale} /> : null}
      </div>

      <p className="mt-3 text-center">{footer || t("thanks")}</p>
    </div>
  );
}

/** The customer's account after this bill (জের, সর্বমোট জের, জমা). */
function Standing({ sale }: { sale: Sale }) {
  const t = useTranslations("receipt");
  const f = useFormat();
  const { before, after } = saleStanding(sale);
  if (before <= 0 && after >= 0) return null;
  return (
    <div
      className="mt-1 space-y-0.5 border-t border-dashed border-black pt-1"
      data-testid="receipt-standing"
    >
      {before > 0 ? (
        <Line
          label={t("previousDue")}
          value={f.money(before, "always")}
          testId="receipt-previous-due"
        />
      ) : null}
      {before > 0 && after >= 0 ? (
        <Line
          label={t("totalDue")}
          value={f.money(after, "always")}
          bold
          testId="receipt-total-due"
        />
      ) : null}
      {after < 0 ? (
        <Line
          label={t("advance")}
          value={f.money(-after, "always")}
          bold
          testId="receipt-advance"
        />
      ) : null}
    </div>
  );
}

function Line({
  label,
  value,
  bold,
  testId,
}: {
  label: string;
  value: string;
  bold?: boolean;
  testId?: string;
}) {
  return (
    <div
      className={cn("flex justify-between gap-2", bold && "text-sm font-bold")}
      data-testid={testId}
    >
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}
