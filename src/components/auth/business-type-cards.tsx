"use client";

import { Pill, Store } from "lucide-react";
import { useTranslations } from "next-intl";
import type { BusinessType } from "@/lib/business-type";
import { cn } from "@/lib/utils";

const TYPES = [
  { id: "retail", icon: Store, title: "typeRetail", body: "typeRetailBody" },
  {
    id: "pharmacy",
    icon: Pill,
    title: "typePharmacy",
    body: "typePharmacyBody",
  },
] as const;

/** Sign-up: what kind of shop it will be, as two radio cards (one is always chosen). */
export function BusinessTypeCards({
  value,
  onChange,
}: {
  value: BusinessType;
  onChange: (type: BusinessType) => void;
}) {
  const t = useTranslations("auth");
  return (
    <fieldset className="flex flex-col gap-2" data-testid="signup-type">
      <legend className="mb-2 text-sm font-medium">{t("businessType")}</legend>
      {TYPES.map((type) => (
        <label
          key={type.id}
          className={cn(
            "flex cursor-pointer items-center gap-3 rounded-xl border bg-card p-3 transition-colors hover:bg-muted/40 has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
            value === type.id && "border-primary bg-primary/5",
          )}
        >
          <input
            type="radio"
            name="businessType"
            value={type.id}
            checked={value === type.id}
            onChange={() => onChange(type.id)}
            className="size-4 shrink-0 accent-primary"
            data-testid={`signup-type-${type.id}`}
          />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">{t(type.title)}</span>
            <span className="block text-xs text-muted-foreground">
              {t(type.body)}
            </span>
          </span>
          <type.icon className="size-5 shrink-0 text-primary" aria-hidden />
        </label>
      ))}
    </fieldset>
  );
}
