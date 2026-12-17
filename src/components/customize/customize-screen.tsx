"use client";

import {
  BookOpenCheck,
  ChevronRight,
  Clock,
  Coins,
  type LucideIcon,
  MessageCircle,
  Percent,
  Pill,
  Ruler,
  Store,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { WHATSAPP_DIRECT_KEY } from "@/components/pos/share-receipt-button";
import { Switch } from "@/components/ui/switch";
import { useBusinessType } from "@/hooks/use-business-type";
import { useSetting } from "@/hooks/use-setting";

interface Card {
  id: string;
  href: string;
  icon: LucideIcon;
  /** Keys in the "customize" namespace. */
  title: string;
  body: string;
}

/** Each card opens one setting. More are added here as the app gets more to customize. */
const CARDS: readonly Card[] = [
  {
    id: "business-type",
    href: "/customize/business-type",
    icon: Store,
    title: "businessTypeCard",
    body: "businessTypeCardBody",
  },
  {
    id: "units",
    href: "/customize/units",
    icon: Ruler,
    title: "unitsCard",
    body: "unitsCardBody",
  },
  {
    id: "currency",
    href: "/customize/currency",
    icon: Coins,
    title: "currencyCard",
    body: "currencyCardBody",
  },
  {
    id: "tax",
    href: "/customize/tax",
    icon: Percent,
    title: "taxCard",
    body: "taxCardBody",
  },
  {
    id: "time-zone",
    href: "/customize/time-zone",
    icon: Clock,
    title: "timeZoneCard",
    body: "timeZoneCardBody",
  },
  {
    id: "payments",
    href: "/customize/payments",
    icon: Coins,
    title: "paymentsCard",
    body: "paymentsCardBody",
  },
];

/** Where a shop makes the app its own. */
export function CustomizeScreen() {
  const t = useTranslations("customize");
  const tp = useTranslations("products");
  const tn = useTranslations("common");
  const { role } = useProfile();
  const whatsapp = useSetting<boolean>(WHATSAPP_DIRECT_KEY, true);
  const pharmacy = useBusinessType() === "pharmacy";
  // A pharmacy's licences and pharmacists (owner only), shown with the other cards.
  // and the medicine catalog on this device (download, update, link products).
  const cards: readonly Card[] = pharmacy
    ? [
        ...CARDS,
        {
          id: "pharmacy-catalog",
          href: "/pharmacy/catalog",
          icon: BookOpenCheck,
          title: "catalogCard",
          body: "catalogCardBody",
        },
        ...(can(role, "settings.manage")
          ? [
              {
                id: "pharmacy-profile",
                href: "/pharmacy/profile",
                icon: Pill,
                title: "pharmacyProfileCard",
                body: "pharmacyProfileCardBody",
              },
            ]
          : []),
      ]
    : CARDS;
  const [saving, setSaving] = useState(false);

  async function setWhatsapp(on: boolean) {
    setSaving(true);
    try {
      await whatsapp.set(on);
      toast.success(t("saved"));
    } catch {
      toast.error(tn("somethingWrong"));
    } finally {
      setSaving(false);
    }
  }

  if (!can(role, "product.edit")) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {tp("noAccess")}
      </p>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      <ul className="flex flex-col gap-2">
        {cards.map((card) => (
          <li key={card.id}>
            <Link
              href={card.href}
              className="flex items-center gap-3 rounded-xl border bg-card p-4 hover:bg-muted/40"
              data-testid={`card-${card.id}`}
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <card.icon className="size-5" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-medium">
                  {t(card.title as never)}
                </span>
                <span className="block text-sm text-muted-foreground">
                  {t(card.body as never)}
                </span>
              </span>
              <ChevronRight
                className="size-5 shrink-0 text-muted-foreground rtl:rotate-180"
                aria-hidden
              />
            </Link>
          </li>
        ))}
        <li>
          <label
            htmlFor="whatsapp-direct"
            className="flex items-center gap-3 rounded-xl border bg-card p-4"
            data-testid="card-whatsapp"
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <MessageCircle className="size-5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{t("whatsappCard")}</span>
              <span className="block text-sm text-muted-foreground">
                {t("whatsappCardBody")}
              </span>
            </span>
            <Switch
              id="whatsapp-direct"
              checked={whatsapp.value !== false}
              disabled={saving || !can(role, "settings.manage")}
              onCheckedChange={(on) => void setWhatsapp(on)}
              data-testid="whatsapp-direct"
            />
          </label>
        </li>
      </ul>
    </div>
  );
}
