"use client";

import { ArrowLeft, Check, ListChecks, Pill, Store } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { pharmacyFilesSaved } from "@/auth/pharmacy-files";
import { preparePharmacy, useProfile } from "@/auth/use-auth";
import { lazyPart } from "@/components/shared/lazy-part";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Button } from "@/components/ui/button";
import { useBusinessType } from "@/hooks/use-business-type";
import { useSetting } from "@/hooks/use-setting";
import { useSavedCurrency } from "@/hooks/use-shop-currency";
import { useTaxConfig } from "@/hooks/use-tax";
import {
  BUSINESS_TYPE_SETTING_KEY,
  type BusinessType,
  pharmacySwitchProblem,
} from "@/lib/business-type";
import { cn } from "@/lib/utils";

// The retail → pharmacy steps (link products to the catalog, opening stock): pharmacy code,
// loaded only when a shop becomes (or is) a pharmacy.
const PharmacyPolicyForm = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/policy-screen").then(
        (m) => m.PharmacyPolicyForm,
      ),
    ),
  { ssr: false },
);
const PharmacyWizard = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/pharmacy-wizard").then(
        (m) => m.PharmacyWizard,
      ),
    ),
  { ssr: false },
);

const TYPES: ReadonlyArray<{ id: BusinessType; icon: typeof Store }> = [
  { id: "retail", icon: Store },
  { id: "pharmacy", icon: Pill },
];

/**
 * What kind of shop this is: a grocery / general store, or a pharmacy (medicines counted in
 * tablets, sold by the strip or box, priced from the printed MRP). Everyone sees the choice; only
 * the owner changes it. A pharmacy needs taka prices with VAT inside them (that is how MRPs are
 * printed), so the switch is refused until the shop is set up that way, with a link to fix it.
 */
export function BusinessTypeScreen() {
  const t = useTranslations("customize.businessType");
  const tn = useTranslations("common");
  const tp = useTranslations("products");
  const { role } = useProfile();
  const current = useBusinessType();
  const setting = useSetting<string | null>(BUSINESS_TYPE_SETTING_KEY, null);
  const currency = useSavedCurrency();
  const tax = useTaxConfig();
  const refusal = useRefusalText();
  const [saving, setSaving] = useState(false);
  const [wizard, setWizard] = useState(false);
  const mayChange = can(role, "settings.manage");
  // Checked against the shop's own settings (the device and the server check again on save).
  const problem = currency
    ? pharmacySwitchProblem({ currency, tax })
    : "pharmacyNeedsTaka";

  if (!can(role, "product.edit")) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {tp("noAccess")}
      </p>
    );
  }

  async function choose(id: BusinessType) {
    if (!mayChange || id === current) return;
    if (id === "pharmacy" && problem) return;
    setSaving(true);
    try {
      // The pharmacy's screens are not on a general store's device (src/auth/pharmacy-files.ts), and
      // the counter needs them the moment the shop is a pharmacy, offline too: so they come first.
      if (id === "pharmacy" && !(await pharmacyFilesSaved())) {
        toast.error(t("needsInternet"));
        return;
      }
      await setting.set(id);
      if (id === "pharmacy") preparePharmacy();
      toast.success(t("saved"));
      // A shop that has just become a pharmacy is walked through what to do next.
      setWizard(id === "pharmacy");
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <Link
        href="/customize"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
        {tn("back")}
      </Link>
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>

      <ul className="flex flex-col gap-2" data-testid="business-type-list">
        {TYPES.map((type) => {
          const selected = type.id === current;
          const blocked = type.id === "pharmacy" && !selected && !!problem;
          return (
            <li key={type.id}>
              <button
                type="button"
                aria-pressed={selected}
                aria-busy={saving}
                disabled={!mayChange || saving || blocked}
                onClick={() => void choose(type.id)}
                data-testid={`business-type-${type.id}`}
                className={cn(
                  "flex w-full items-center gap-3 rounded-xl border bg-card p-4 text-start transition-colors disabled:cursor-not-allowed",
                  mayChange && !blocked && "hover:bg-muted/40",
                  selected && "border-primary bg-primary/5",
                  blocked && "opacity-70",
                )}
              >
                <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <type.icon className="size-5" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{t(type.id)}</span>
                  <span className="block text-sm text-muted-foreground">
                    {t(`${type.id}Body`)}
                  </span>
                </span>
                {selected ? (
                  <Check className="size-5 shrink-0 text-primary" aria-hidden />
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>

      {current !== "pharmacy" && problem ? (
        <div
          className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          role="note"
          data-testid="pharmacy-blocked"
        >
          <p>{t(problem)}</p>
          <Link
            href={
              problem === "pharmacyNeedsTaka"
                ? "/customize/currency"
                : "/customize/tax"
            }
            className="mt-1 inline-block font-medium text-primary underline-offset-4 hover:underline"
          >
            {problem === "pharmacyNeedsTaka" ? t("openCurrency") : t("openTax")}
          </Link>
        </div>
      ) : null}

      {current === "pharmacy" && wizard ? (
        <PharmacyWizard onClose={() => setWizard(false)} />
      ) : current === "pharmacy" && mayChange ? (
        <Button
          type="button"
          variant="outline"
          className="self-start"
          onClick={() => setWizard(true)}
          data-testid="open-pharmacy-wizard"
        >
          <ListChecks aria-hidden />
          {t("setupSteps")}
        </Button>
      ) : null}

      {current === "pharmacy" ? (
        <PharmacyPolicyCard mayChange={mayChange} />
      ) : null}

      {mayChange ? null : (
        <p className="text-sm text-muted-foreground">{t("ownerOnly")}</p>
      )}
    </div>
  );
}

/**
 * The pharmacy's rules (default discount, cashier cap, prescriptions, receipt): pharmacy code, the
 * same form as the /pharmacy/policy page, loaded only for a pharmacy.
 */
function PharmacyPolicyCard({ mayChange }: { mayChange: boolean }) {
  const t = useTranslations("customize.businessType");
  return (
    <section className="flex flex-col gap-2">
      <h3 className="font-medium">{t("policyTitle")}</h3>
      <PharmacyPolicyForm mayChange={mayChange} />
      <Link
        href="/pharmacy/profile"
        className="mt-1 text-sm font-medium text-primary underline-offset-4 hover:underline"
        data-testid="open-pharmacy-profile"
      >
        {t("openProfile")}
      </Link>
    </section>
  );
}
