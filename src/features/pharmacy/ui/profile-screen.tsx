"use client";

import { Plus, UserRoundX } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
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
import { useShopToday } from "@/hooks/use-batches";
import { usePharmacyProfile } from "@/hooks/use-pharmacy";
import { useSetting } from "@/hooks/use-setting";
import { useFormat } from "@/i18n/use-format";
import {
  PHARMACIST_GRADES,
  PHARMACY_ACCREDITATIONS,
  PHARMACY_PROFILE_SETTING_KEY,
  type Pharmacist,
  type PharmacyProfile,
  pharmacistOn,
} from "@/lib/business-type";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** The profile as the setting stores it (empty dates as null, no undefined anywhere). */
function toSetting(p: PharmacyProfile): Json {
  return {
    drugLicenceNo: p.drugLicenceNo.trim(),
    drugLicenceExpiry: p.drugLicenceExpiry || null,
    tradeLicenceNo: p.tradeLicenceNo.trim(),
    binNo: p.binNo.trim(),
    dncLicenceNo: p.dncLicenceNo.trim(),
    dncLicenceExpiry: p.dncLicenceExpiry || null,
    accreditation: p.accreditation,
    pharmacists: p.pharmacists.map((x) => ({
      name: x.name.trim(),
      regNo: x.regNo.trim(),
      grade: x.grade,
      from: x.from,
      to: x.to || null,
    })),
  };
}

/**
 * The pharmacy's licences and pharmacists (owner only; plan §9.6): the drug licence and the
 * pharmacist on duty print on every receipt. A pharmacist who leaves is ended with a date, never
 * deleted, so older receipts keep the name that was on them.
 */
export function PharmacyProfileScreen() {
  const t = useTranslations("pharmacy.profile");
  const { role } = useProfile();
  const saved = usePharmacyProfile();
  const setting = useSetting<Json>(PHARMACY_PROFILE_SETTING_KEY, null);
  const refusal = useRefusalText();
  const today = useShopToday();
  const f = useFormat();
  const [draft, setDraft] = useState<PharmacyProfile | null>(null);
  const [saving, setSaving] = useState(false);
  const profile = draft ?? saved;
  const owner = can(role, "settings.manage");
  const onDuty = pharmacistOn(profile, today);

  if (!owner)
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {t("ownerOnly")}
      </p>
    );

  const change = (patch: Partial<PharmacyProfile>) =>
    setDraft({ ...profile, ...patch });
  const changePharmacist = (index: number, patch: Partial<Pharmacist>) =>
    change({
      pharmacists: profile.pharmacists.map((p, i) =>
        i === index ? { ...p, ...patch } : p,
      ),
    });
  const incomplete = profile.pharmacists.some(
    (p) => !p.name.trim() || !p.from || (p.to ? p.to < p.from : false),
  );

  async function save() {
    if (!draft || incomplete) return;
    setSaving(true);
    try {
      await setting.set(toSetting(draft));
      setDraft(null);
      toast.success(t("saved"));
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  const text = (
    key: "drugLicenceNo" | "tradeLicenceNo" | "binNo" | "dncLicenceNo",
    max: number,
  ) => (
    <div className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
      <label htmlFor={`profile-${key}`}>{t(key)}</label>
      <Input
        id={`profile-${key}`}
        value={profile[key]}
        maxLength={max}
        onChange={(e) => change({ [key]: e.target.value })}
        className="font-mono"
        data-testid={`profile-${key}`}
      />
    </div>
  );
  const date = (key: "drugLicenceExpiry" | "dncLicenceExpiry") => (
    <div className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
      <label htmlFor={`profile-${key}`}>{t(key)}</label>
      <Input
        id={`profile-${key}`}
        type="date"
        value={profile[key] ?? ""}
        onChange={(e) => change({ [key]: e.target.value || null })}
        data-testid={`profile-${key}`}
      />
      {profile[key] && profile[key] < today ? (
        <span className="text-destructive">{t("licenceExpired")}</span>
      ) : null}
    </div>
  );

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <BackLink href="/customize" />
      <div>
        <h2 className="text-xl font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("intro")}</p>
      </div>

      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2">
        {text("drugLicenceNo", 60)}
        {date("drugLicenceExpiry")}
        {text("tradeLicenceNo", 60)}
        {text("binNo", 40)}
        {text("dncLicenceNo", 60)}
        {date("dncLicenceExpiry")}
        <div className="flex flex-col gap-1 text-xs font-medium text-muted-foreground sm:col-span-2">
          <label htmlFor="profile-accreditation">{t("accreditation")}</label>
          <Select
            value={profile.accreditation}
            onValueChange={(v) =>
              change({
                accreditation: v as PharmacyProfile["accreditation"],
              })
            }
          >
            <SelectTrigger
              id="profile-accreditation"
              className="w-full"
              data-testid="profile-accreditation"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PHARMACY_ACCREDITATIONS.map((a) => (
                <SelectItem key={a} value={a}>
                  {t(`accreditations.${a}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </section>

      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-medium">{t("pharmacists")}</h3>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              change({
                pharmacists: [
                  ...profile.pharmacists,
                  { name: "", regNo: "", grade: "A", from: today, to: null },
                ],
              })
            }
            data-testid="add-pharmacist"
          >
            <Plus aria-hidden />
            {t("addPharmacist")}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {onDuty ? t("onDuty", { name: onDuty.name }) : t("nobodyOnDuty")}
        </p>
        {profile.pharmacists.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("noPharmacists")}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {profile.pharmacists.map((p, i) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no id of their own
                key={i}
                className="grid gap-2 rounded-lg border p-3 sm:grid-cols-6"
                data-testid="pharmacist-row"
              >
                <div className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-3">
                  <label htmlFor={`pharmacist-name-${i}`}>{t("name")}</label>
                  <Input
                    id={`pharmacist-name-${i}`}
                    value={p.name}
                    maxLength={120}
                    onChange={(e) =>
                      changePharmacist(i, { name: e.target.value })
                    }
                    aria-invalid={!p.name.trim()}
                    data-testid="pharmacist-name"
                  />
                </div>
                <div className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
                  <label htmlFor={`pharmacist-reg-${i}`}>{t("regNo")}</label>
                  <Input
                    id={`pharmacist-reg-${i}`}
                    value={p.regNo}
                    maxLength={40}
                    className="font-mono"
                    onChange={(e) =>
                      changePharmacist(i, { regNo: e.target.value })
                    }
                    data-testid="pharmacist-reg"
                  />
                </div>
                <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                  <label htmlFor={`pharmacist-grade-${i}`}>{t("grade")}</label>
                  <Select
                    value={p.grade}
                    onValueChange={(v) =>
                      changePharmacist(i, { grade: v as Pharmacist["grade"] })
                    }
                  >
                    <SelectTrigger
                      id={`pharmacist-grade-${i}`}
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PHARMACIST_GRADES.map((g) => (
                        <SelectItem key={g} value={g}>
                          {g}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-3">
                  <label htmlFor={`pharmacist-from-${i}`}>{t("from")}</label>
                  <Input
                    id={`pharmacist-from-${i}`}
                    type="date"
                    value={p.from}
                    onChange={(e) =>
                      changePharmacist(i, { from: e.target.value })
                    }
                  />
                </div>
                <div className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-3">
                  <label htmlFor={`pharmacist-to-${i}`}>{t("to")}</label>
                  {p.to ? (
                    <Input
                      id={`pharmacist-to-${i}`}
                      type="date"
                      value={p.to}
                      min={p.from}
                      onChange={(e) =>
                        changePharmacist(i, { to: e.target.value || null })
                      }
                    />
                  ) : (
                    <Button
                      id={`pharmacist-to-${i}`}
                      size="sm"
                      variant="outline"
                      onClick={() => changePharmacist(i, { to: today })}
                      data-testid="end-pharmacist"
                    >
                      <UserRoundX aria-hidden />
                      {t("end", { date: f.date(`${today}T12:00:00Z`) })}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {incomplete ? (
          <p className="text-xs text-destructive" role="alert">
            {t("incomplete")}
          </p>
        ) : null}
      </section>

      <div className="flex justify-end gap-2">
        {draft ? (
          <Button variant="outline" onClick={() => setDraft(null)}>
            {t("discard")}
          </Button>
        ) : null}
        <Button
          disabled={!draft || incomplete || saving}
          onClick={() => void save()}
          data-testid="save-profile"
        >
          {t("save")}
        </Button>
      </div>
    </div>
  );
}
