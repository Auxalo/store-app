"use client";

import { Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { MoneyField } from "@/components/pos/money-field";
import { BackLink } from "@/components/shared/back-link";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { CatalogCompanyRow } from "@/db/local/types";
import { usePharmacyPolicy } from "@/hooks/use-business-type";
import { useSetting } from "@/hooks/use-setting";
import { useFormat } from "@/i18n/use-format";
import {
  MAX_COMPANY_CAPS,
  PHARMACY_POLICY_SETTING_KEY,
  type PharmacyPolicy,
  RX_LEVELS,
  RX_POLICY_KINDS,
  type RxLevel,
  type RxPolicyKind,
} from "@/lib/business-type";
import { getCatalogDb } from "../catalog/db";

/**
 * The pharmacy's counter rules (`pharmacy.policy`, plan §8.4, §8.5), on one page: the default
 * discount, the cashier's cap, caps per company, what the counter asks for each controlled class,
 * and what the receipt prints. Everyone who may open it sees the rules; only the owner changes them.
 */
export function PharmacyPolicyScreen() {
  const t = useTranslations("pharmacy.policy");
  const { role } = useProfile();
  const mayChange = can(role, "settings.manage");
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <BackLink href="/customize/business-type" label={t("back")} />
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>
      <PharmacyPolicyForm mayChange={mayChange} />
      {mayChange ? null : (
        <p className="text-sm text-muted-foreground">{t("ownerOnly")}</p>
      )}
    </div>
  );
}

/** Saves a changed policy (the whole value, so nothing else is lost) and says so. */
function usePolicySave() {
  const t = useTranslations("pharmacy.policy");
  const policy = usePharmacyPolicy();
  const setting = useSetting<Partial<PharmacyPolicy> | null>(
    PHARMACY_POLICY_SETTING_KEY,
    null,
  );
  const refusal = useRefusalText();
  const [saving, setSaving] = useState(false);
  async function save(changes: Partial<PharmacyPolicy>): Promise<boolean> {
    setSaving(true);
    try {
      await setting.set({ ...policy, ...changes });
      toast.success(t("saved"));
      return true;
    } catch (error) {
      toast.error(refusal(error));
      return false;
    } finally {
      setSaving(false);
    }
  }
  return { policy, save, saving };
}

/**
 * The rules themselves (also on the shop-type page, under the pharmacy choice). Basis points are
 * hundredths of a percent, so a box reading "10" is 1000 = 10%.
 */
export function PharmacyPolicyForm({ mayChange }: { mayChange: boolean }) {
  const t = useTranslations("pharmacy.policy");
  const { policy, save, saving } = usePolicySave();
  const off = !mayChange || saving;
  return (
    <div className="flex flex-col gap-3" data-testid="pharmacy-policy">
      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4">
        <h3 className="font-medium">{t("discountsTitle")}</h3>
        <BpRow
          id="default-discount"
          label={t("defaultDiscount")}
          hint={t("defaultDiscountHint")}
          value={policy.defaultDiscountBp}
          disabled={off}
          onSave={(bp) => save({ defaultDiscountBp: bp })}
        />
        <BpRow
          id="cashier-cap"
          label={t("cashierCap")}
          hint={t("cashierCapHint")}
          value={policy.cashierMaxDiscountBp}
          disabled={off}
          onSave={(bp) => save({ cashierMaxDiscountBp: bp })}
        />
        <CompanyCaps
          caps={policy.companyMaxDiscountBp}
          disabled={off}
          onSave={(caps) => save({ companyMaxDiscountBp: caps })}
        />
      </section>

      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4">
        <div>
          <h3 className="font-medium">{t("rxTitle")}</h3>
          <p className="text-xs text-muted-foreground">{t("rxIntro")}</p>
        </div>
        {RX_POLICY_KINDS.map((kind) => (
          <RxLevelRow
            key={kind}
            kind={kind}
            value={policy.rx[kind]}
            disabled={off || kind === "narcotic"}
            onChange={(level) =>
              void save({ rx: { ...policy.rx, [kind]: level } })
            }
          />
        ))}
        <p className="text-xs text-muted-foreground">{t("narcoticNote")}</p>
        <Link
          href="/pharmacy/profile"
          className="text-sm font-medium text-primary underline-offset-4 hover:underline"
        >
          {t("dncLicence")}
        </Link>
      </section>

      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4">
        <h3 className="font-medium">{t("receiptTitle")}</h3>
        <SwitchRow
          id="receipt-show-batch"
          label={t("receiptShowBatch")}
          hint={t("receiptShowBatchHint")}
          checked={policy.receiptShowBatch}
          disabled={off}
          onChange={(on) => void save({ receiptShowBatch: on })}
        />
        <SwitchRow
          id="receipt-signature"
          label={t("signatureLine")}
          hint={t("signatureLineHint")}
          checked={policy.receiptSignatureLine}
          disabled={off}
          onChange={(on) => void save({ receiptSignatureLine: on })}
        />
      </section>
    </div>
  );
}

function BpRow({
  id,
  label,
  hint,
  value,
  disabled,
  onSave,
}: {
  id: string;
  label: string;
  hint: string;
  value: number;
  disabled: boolean;
  onSave: (bp: number) => Promise<boolean>;
}) {
  const t = useTranslations("pharmacy.policy");
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? value;
  const tooBig = shown > 10_000;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <MoneyField
          id={id}
          value={shown}
          onValue={(v) => setDraft(v ?? 0)}
          disabled={disabled}
          aria-invalid={tooBig}
          className="w-24"
          data-testid={id}
        />
        <span>%</span>
        <Button
          type="button"
          size="sm"
          disabled={disabled || draft === null || tooBig}
          onClick={async () => {
            if (draft === null) return;
            if (await onSave(draft)) setDraft(null);
          }}
          data-testid={`${id}-save`}
        >
          {t("save")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

function SwitchRow({
  id,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <label htmlFor={id} className="flex items-center gap-3 text-sm">
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
        data-testid={id}
      />
      <span className="min-w-0 flex-1">
        <span className="block">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </label>
  );
}

function RxLevelRow({
  kind,
  value,
  disabled,
  onChange,
}: {
  kind: RxPolicyKind;
  value: RxLevel;
  disabled: boolean;
  onChange: (level: RxLevel) => void;
}) {
  const t = useTranslations("pharmacy.policy");
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm">{t(`kind.${kind}`)}</span>
      <Select
        value={value}
        onValueChange={(v) => onChange(v as RxLevel)}
        disabled={disabled}
      >
        <SelectTrigger
          className="h-9 w-56"
          aria-label={t(`kind.${kind}`)}
          data-testid={`rx-level-${kind}`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {RX_LEVELS.map((level) => (
            <SelectItem key={level} value={level}>
              {t(`level.${level}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** The catalog's companies on this device, by name (empty until the catalog has downloaded). */
function useCompanies(): CatalogCompanyRow[] {
  const [rows, setRows] = useState<CatalogCompanyRow[]>([]);
  useEffect(() => {
    let cancelled = false;
    getCatalogDb()
      .companies.toArray()
      .then((all) => {
        if (!cancelled)
          setRows(all.sort((a, b) => a.name.localeCompare(b.name, "en")));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return rows;
}

/** The most a company's medicines may get off (each line), as a list the owner adds to. */
function CompanyCaps({
  caps,
  disabled,
  onSave,
}: {
  caps: Record<string, number>;
  disabled: boolean;
  onSave: (caps: Record<string, number>) => Promise<boolean>;
}) {
  const t = useTranslations("pharmacy.policy");
  const f = useFormat();
  const companies = useCompanies();
  const byId = useMemo(
    () => new Map(companies.map((c) => [c.id, c])),
    [companies],
  );
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [bp, setBp] = useState<number | null>(null);
  const q = query.trim().toLowerCase();
  const matches =
    q === ""
      ? []
      : companies
          .filter(
            (c) =>
              !(c.id in caps) &&
              (c.name.toLowerCase().includes(q) ||
                c.short.toLowerCase().includes(q)),
          )
          .slice(0, 8);
  const entries = Object.entries(caps).sort(([a], [b]) =>
    (byId.get(a)?.name ?? a).localeCompare(byId.get(b)?.name ?? b, "en"),
  );
  const full = entries.length >= MAX_COMPANY_CAPS;

  return (
    <div className="flex flex-col gap-2" data-testid="company-caps">
      <span className="text-sm">{t("companyCaps")}</span>
      <p className="text-xs text-muted-foreground">{t("companyCapsHint")}</p>
      {entries.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {entries.map(([id, cap]) => (
            <li
              key={id}
              className="flex items-center gap-2 rounded-lg border px-2 py-1 text-sm"
              data-testid="company-cap"
            >
              <span className="min-w-0 flex-1 truncate">
                {byId.get(id)?.name ?? id}
              </span>
              <span className="font-medium tabular-nums">
                {f.number(cap / 100)}%
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={t("removeCap")}
                onClick={() => {
                  const { [id]: _gone, ...rest } = caps;
                  void onSave(rest);
                }}
              >
                <Trash2 aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {disabled || full ? null : (
        <div className="flex flex-col gap-2 rounded-lg border border-dashed p-2">
          {picked ? (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate font-medium">
                {byId.get(picked)?.name ?? picked}
              </span>
              <MoneyField
                aria-label={t("companyCapValue")}
                value={bp}
                onValue={setBp}
                className="h-8 w-20"
                data-testid="company-cap-value"
              />
              <span>%</span>
              <Button
                type="button"
                size="sm"
                disabled={bp === null || bp > 10_000}
                onClick={async () => {
                  if (bp === null) return;
                  if (await onSave({ ...caps, [picked]: bp })) {
                    setPicked(null);
                    setBp(null);
                    setQuery("");
                  }
                }}
                data-testid="company-cap-add"
              >
                <Plus aria-hidden />
                {t("addCap")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setPicked(null)}
              >
                {t("cancel")}
              </Button>
            </div>
          ) : (
            <>
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  companies.length > 0 ? t("findCompany") : t("noCompanies")
                }
                disabled={companies.length === 0}
                className="h-9"
                data-testid="company-search"
              />
              {matches.length > 0 ? (
                <ul className="flex flex-col">
                  {matches.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        className="w-full rounded-md px-2 py-1 text-start text-sm hover:bg-muted"
                        onClick={() => setPicked(c.id)}
                      >
                        {c.name}
                        {c.short ? (
                          <span className="ms-1 text-xs text-muted-foreground">
                            {c.short}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}
