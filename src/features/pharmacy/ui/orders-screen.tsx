"use client";

import {
  ClipboardList,
  Copy,
  MessageCircle,
  PackageCheck,
  Printer,
  Share2,
  Truck,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { whatsappLink } from "@/components/pos/share-receipt-button";
import { EmptyState } from "@/components/shared/empty-state";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCommand, useList } from "@/data/hooks";
import type { ShortListItem } from "@/db/local/types";
import { useShopToday } from "@/hooks/use-batches";
import { useShopName } from "@/hooks/use-shop-name";
import { useFormat } from "@/i18n/use-format";
import { printElementA4InWindow } from "@/lib/print/print-window";
import {
  type OrderGroup,
  type OrderLine,
  todaysOrderText,
} from "@/lib/reorder";
import { useTodaysOrder } from "@/reports/use-ordering";

/**
 * "আজকের অর্ডার" (today's order, plan §7.6, §15.1): the short list's open rows and the reorder list
 * (low stock, one brand per generic + strength + form), one line per product in whole boxes,
 * grouped by manufacturer with the suppliers who bring it (supplier.companyIds). Sent to the
 * supplier as WhatsApp text (Bangla), copied, or printed; a company's asked-for rows can then be
 * marked "ordered".
 */
export function OrdersScreen() {
  const t = useTranslations("pharmacy.orders");
  const f = useFormat();
  const order = useTodaysOrder();
  const today = useShopToday();
  const shopName = useShopName();
  const printRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(
    () => (order?.groups ?? []).filter((g) => g.lines.length > 0),
    [order],
  );
  const count = groups.reduce((n, g) => n + g.lines.length, 0);
  const text = useMemo(
    () => todaysOrderText(groups, { date: today, shopName }),
    [groups, today, shopName],
  );

  async function share() {
    if (typeof navigator !== "undefined" && "share" in navigator) {
      try {
        await navigator.share({ title: t("title"), text });
        return;
      } catch (error) {
        if ((error as Error).name === "AbortError") return;
      }
    }
    await copy();
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("copied"));
    } catch {
      toast.error(t("copyFailed"));
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">{t("title")}</h2>
          <p className="text-sm text-muted-foreground">
            {f.date(today)}
            {order ? ` · ${t("items", { count, n: f.integer(count) })}` : ""}
          </p>
        </div>
        <Button variant="outline" asChild>
          <Link href="/pharmacy/short-list">
            <ClipboardList aria-hidden />
            {t("shortList")}
          </Link>
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">{t("hint")}</p>

      {order === undefined ? (
        <div className="flex flex-col gap-2" aria-busy="true">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-32 w-full" />
          ))}
        </div>
      ) : groups.length === 0 ? (
        <EmptyState icon={PackageCheck} title={t("empty")} />
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <Button asChild data-testid="order-whatsapp">
              <a
                href={whatsappLink("", text)}
                target="_blank"
                rel="noopener noreferrer"
              >
                <MessageCircle aria-hidden />
                {t("whatsapp")}
              </a>
            </Button>
            <Button
              variant="outline"
              onClick={() => void share()}
              data-testid="order-share"
            >
              <Share2 aria-hidden />
              {t("share")}
            </Button>
            <Button
              variant="outline"
              onClick={() => void copy()}
              data-testid="order-copy"
            >
              <Copy aria-hidden />
              {t("copy")}
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                printRef.current && printElementA4InWindow(printRef.current)
              }
              data-testid="order-print"
            >
              <Printer aria-hidden />
              {t("print")}
            </Button>
          </div>
          <div ref={printRef} className="flex flex-col gap-3">
            <div className="hidden print:block">
              <p className="text-lg font-semibold">
                {t("title")} — {f.date(today)}
              </p>
              {shopName ? <p>{shopName}</p> : null}
            </div>
            <OpenRows>
              {(rowsById) =>
                groups.map((g) => (
                  <GroupCard
                    key={g.companyId ?? `n:${g.companyName}`}
                    group={g}
                    rowsById={rowsById}
                  />
                ))
              }
            </OpenRows>
          </div>
        </>
      )}
    </div>
  );
}

/** The short list's open rows (their versions, to mark them ordered), by id. */
function OpenRows({
  children,
}: {
  children: (rows: ReadonlyMap<string, ShortListItem>) => React.ReactNode;
}) {
  const list = useList("shortList", { status: "open" }, { pageSize: 200 });
  const rows = useMemo(
    () => new Map((list.items as ShortListItem[]).map((r) => [r.id, r])),
    [list.items],
  );
  return <>{children(rows)}</>;
}

function GroupCard({
  group,
  rowsById,
}: {
  group: OrderGroup;
  rowsById: ReadonlyMap<string, ShortListItem>;
}) {
  const t = useTranslations("pharmacy.orders");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const [busy, setBusy] = useState(false);
  const asked = group.lines.flatMap((l) => l.shortListIds);
  const markable = asked
    .map((id) => rowsById.get(id))
    .filter((r): r is ShortListItem => !!r && r.status === "open");

  async function markOrdered() {
    setBusy(true);
    try {
      for (const row of markable)
        await run(
          "shortList.update",
          { id: row.id, changes: { status: "ordered" } },
          { baseVersion: row.version },
        );
      toast.success(t("markedOrdered"));
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card data-testid="order-group" className="break-inside-avoid">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">
          {group.companyName || t("otherCompanies")}
        </CardTitle>
        <p className="flex items-center gap-1 text-xs text-muted-foreground">
          <Truck className="size-3.5 shrink-0" aria-hidden />
          {group.suppliers.length > 0
            ? t("suppliers", {
                names: group.suppliers.map((s) => s.name).join(", "),
              })
            : group.companyId
              ? t("noSupplier")
              : t("unknownCompany")}
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <ol className="divide-y">
          {group.lines.map((line, i) => (
            <OrderLineRow key={line.key} line={line} index={i} />
          ))}
        </ol>
        {markable.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            className="self-start print:hidden"
            disabled={busy}
            onClick={() => void markOrdered()}
            data-testid="order-mark-ordered"
          >
            <PackageCheck aria-hidden />
            {t("markOrdered", { n: f.integer(markable.length) })}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

function OrderLineRow({ line, index }: { line: OrderLine; index: number }) {
  const t = useTranslations("pharmacy.orders");
  const f = useFormat();
  return (
    <li
      className="flex items-center justify-between gap-3 py-1.5 text-sm"
      data-testid="order-line"
    >
      <span className="min-w-0">
        <span className="me-1 text-muted-foreground">
          {f.integer(index + 1)}.
        </span>
        <span className="font-medium">{line.name}</span>
        <span className="ms-2 inline-flex gap-1 print:hidden">
          {line.reorder ? (
            <Badge variant="secondary">{t("lowStock")}</Badge>
          ) : null}
          {line.shortListIds.length > 0 ? (
            <Badge variant="outline">{t("askedFor")}</Badge>
          ) : null}
        </span>
      </span>
      <span className="shrink-0 font-semibold" data-testid="order-qty">
        {line.boxes !== null
          ? t("boxes", { count: line.boxes, n: f.integer(line.boxes) })
          : line.qtyText || t("askQty")}
      </span>
    </li>
  );
}
