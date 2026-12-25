"use client";

import { ArrowLeftRight } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ReturnDialog } from "@/components/returns/return-dialog";
import { Button } from "@/components/ui/button";
import { useRecord } from "@/data/hooks";
import type { ReturnDoc, Sale } from "@/db/local/types";
import { newId } from "@/lib/ids";
import { useExchangeRequest } from "@/stores/exchange";

/** "বদল": choose what comes back from this sale, then the new items at the counter. */
export function ExchangeButton({ sale }: { sale: Sale }) {
  const t = useTranslations("pharmacy.exchange");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="outline"
        onClick={() => setOpen(true)}
        data-testid="exchange-items"
      >
        <ArrowLeftRight aria-hidden />
        {t("title")}
      </Button>
      <ReturnDialog
        kind="sale"
        refId={sale.id}
        open={open}
        onClose={() => setOpen(false)}
        onExchange={(goods) => {
          useExchangeRequest.getState().ask({
            customerId: sale.customerId,
            customerName: sale.customerName,
            exchange: {
              ret: { id: newId(), saleId: sale.id, ...goods },
              newSaleId: newId(),
              invoiceNo: sale.invoiceNo,
              refund: goods.cashBack,
            },
          });
          setOpen(false);
          router.push("/pos");
        }}
      />
    </>
  );
}

/** The other half of an exchange: the sale this one's goods came from, or the sale made for them. */
export function ExchangeLinks({
  sale,
  returns,
}: {
  sale: Sale;
  returns: ReturnDoc[];
}) {
  const t = useTranslations("pharmacy.exchange");
  const back = useRecord("returns", sale.exchangeOf ?? null)
    .record as unknown as ReturnDoc | undefined;
  const next = returns.filter((r) => r.exchangeSaleId && r.status !== "voided");
  if (!back && next.length === 0) return null;
  const link = "font-medium text-primary hover:underline";
  return (
    <div
      className="flex flex-col gap-1 rounded-xl border bg-card p-3 text-sm print:hidden"
      data-testid="exchange-links"
    >
      {back ? (
        <Link
          href={`/sales/view?id=${encodeURIComponent(back.refId)}`}
          className={link}
        >
          {t("madeFor", { invoice: back.refNo })}
        </Link>
      ) : null}
      {next.map((r) => (
        <Link
          key={r.id}
          href={`/sales/view?id=${encodeURIComponent(r.exchangeSaleId ?? "")}`}
          className={link}
        >
          {t("newSale", { no: r.returnNo })}
        </Link>
      ))}
    </div>
  );
}
