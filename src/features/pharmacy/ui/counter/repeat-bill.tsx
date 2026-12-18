"use client";

import { RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { Button } from "@/components/ui/button";
import { useList } from "@/data/hooks";
import { localRecord } from "@/data/local";
import { useDataMode } from "@/data/mode-store";
import { fetchRecord } from "@/data/online";
import { getLocalDb } from "@/db/local/db";
import type { Sale, SaleItem } from "@/db/local/types";
import { loadProductsOf } from "@/hooks/use-batches";
import { repeatBill } from "@/lib/repeat-bill";
import { useRepeatBill } from "@/stores/repeat-bill";

/**
 * "আগের মতো দিন" (plan §8.7): a new cart from a sale's lines at today's prices, with a fresh
 * first-expiry-first allocation, for a patient who comes back every month. From a sale's page, or
 * a customer's (their last sale). The counter adds the lines (the cart there is put on hold).
 */

async function saleWithItems(
  saleId: string,
  mode: "online" | "offline",
): Promise<{ sale: Sale; items: SaleItem[] } | null> {
  const found =
    mode === "online"
      ? await fetchRecord("sales", saleId)
      : await localRecord(getLocalDb(), "sales", saleId);
  if (!found) return null;
  const record = found.record as unknown as Sale & { items?: SaleItem[] };
  return { sale: record, items: record.items ?? [] };
}

function useRepeat() {
  const t = useTranslations("pharmacy.counter");
  const router = useRouter();
  const mode = useDataMode() === "online" ? "online" : "offline";
  const ask = useRepeatBill((s) => s.ask);
  const [busy, setBusy] = useState(false);
  async function go(
    saleId: string,
    loaded?: { sale: Sale; items: SaleItem[] },
  ) {
    setBusy(true);
    try {
      const found = loaded ?? (await saleWithItems(saleId, mode));
      if (!found) throw new Error("NOT_FOUND");
      const products = await loadProductsOf(
        [...new Set(found.items.map((i) => i.productId))],
        mode,
      );
      const plan = repeatBill(
        found.items.map((i) => ({
          productId: i.productId,
          productName: i.productName,
          unit: i.unit,
          qty: Number(i.qty),
          factor: i.factor ?? 1,
        })),
        products,
      );
      if (plan.lines.length === 0) {
        toast.error(t("repeatNothing"));
        return;
      }
      ask({
        saleId: found.sale.id,
        invoiceNo: found.sale.invoiceNo,
        customerId: found.sale.customerId ?? null,
        customerName: found.sale.customerName ?? "",
        lines: plan.lines,
        skipped: plan.skipped.map((s) => s.productName),
      });
      router.push("/pos");
    } catch {
      toast.error(t("repeatFailed"));
    } finally {
      setBusy(false);
    }
  }
  return { go, busy };
}

/** On a sale's page: repeat this sale. */
export function RepeatSaleButton({
  sale,
  items,
}: {
  sale: Sale;
  items: SaleItem[];
}) {
  const t = useTranslations("pharmacy.counter");
  const { role } = useProfile();
  const { go, busy } = useRepeat();
  if (!can(role, "sale.create") || items.length === 0) return null;
  return (
    <Button
      variant="outline"
      onClick={() => void go(sale.id, { sale, items })}
      disabled={busy}
      data-testid="repeat-bill"
    >
      <RotateCcw aria-hidden />
      {t("repeat")}
    </Button>
  );
}

/** On a customer's page: repeat their last sale. */
export function RepeatLastBillButton({ customerId }: { customerId: string }) {
  const t = useTranslations("pharmacy.counter");
  const { role } = useProfile();
  const { go, busy } = useRepeat();
  const last = useList(
    "sales",
    { customerId, status: "active", sort: "newest" },
    { pageSize: 1 },
  );
  const sale = (last.items as unknown as Sale[])[0];
  if (!can(role, "sale.create") || !sale) return null;
  return (
    <Button
      variant="outline"
      onClick={() => void go(sale.id)}
      disabled={busy}
      data-testid="repeat-last-bill"
    >
      <RotateCcw aria-hidden />
      {t("repeatLast", { invoice: sale.invoiceNo })}
    </Button>
  );
}
