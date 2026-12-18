"use client";

import { AlertTriangle, Ban, FileX2, Repeat } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDataMode } from "@/data/mode-store";
import { usePharmacyPolicy } from "@/hooks/use-business-type";
import { usePharmacyProfile } from "@/hooks/use-pharmacy";
import { bnToEn } from "@/lib/numerals";
import {
  type RxBlock,
  type RxNeed,
  type RxProblem,
  rxBlockHasDetails,
  rxNeed,
  rxProblems,
} from "@/lib/rx";
import { cn } from "@/lib/utils";
import { useCart } from "@/stores/cart";
import { useCounterUi } from "@/stores/counter-ui";
import { rxConfirmKey, rxLinesOf, rxReuse, rxToSend } from "./complete-check";

/** The "প্রেসক্রিপশন নেই" reasons (i18n keys in pharmacy.rx.reasons). */
const REASONS = [
  "verbal",
  "old",
  "notBrought",
  "emergency",
  "regular",
] as const;

const EMPTY: RxBlock = { patient: { name: "" }, doctor: { name: "" } };

/**
 * The Rx sheet (plan §8.5): patient, doctor and the prescription, kept on the cart as typed.
 * Opened at Complete when the bill needs it (`need`: an `ask` / `require` class, a psychotropic,
 * a reused prescription) or by hand (F8, the cart's "রোগী / ডাক্তার"). An `ask` class takes
 * "প্রেসক্রিপশন নেই" and a reason chip instead (2 taps); a narcotic needs everything and the shop's
 * DNC licence; a psychotropic's reused prescription warns, with the "মাসিক / রিপিট" chip.
 */
export function RxSheet({
  open,
  completing,
  need: given,
  problemCode,
  onClose,
  onConfirm,
}: {
  open: boolean;
  /** Opened at Complete: confirming goes on with the sale. */
  completing: boolean;
  /** What the bill needs, as Complete worked it out (by hand: worked out here). */
  need: RxNeed | null;
  /** A refusal the sale got (RX_REQUIRED, NARCOTIC_LICENCE, RX_REUSED). */
  problemCode?: string;
  onClose: () => void;
  /** Done: `key` is what was confirmed (complete-check rxConfirmKey). */
  onConfirm: (key: string) => void;
}) {
  const t = useTranslations("pharmacy.rx");
  const rx = useCart((s) => s.rx) ?? EMPTY;
  const setRx = useCart((s) => s.setRx);
  const lines = useCart((s) => s.lines);
  const medicines = useCounterUi((s) => s.medicines);
  const policy = usePharmacyPolicy();
  const profile = usePharmacyProfile();
  const mode = useDataMode() === "online" ? "online" : "offline";
  const dncLicence = profile.dncLicenceNo.trim() !== "";
  const need = useMemo(
    () => given ?? rxNeed(rxLinesOf(lines, medicines), policy.rx),
    [given, lines, medicines, policy.rx],
  );
  const problems = rxProblems(need, rxToSend(rx), { dncLicence });
  const [noRx, setNoRx] = useState(false);
  // A narcotic's or psychotropic's prescription used before (offline: this device's records;
  // online: the shop's, asked of the server).
  const [reuse, setReuse] = useState<"ok" | "warn" | "block">("ok");
  // The sheet stays mounted for the whole counter session: each opening starts on the fields, not
  // on the last bill's "প্রেসক্রিপশন নেই" chips or its reuse answer.
  useEffect(() => {
    if (!open) return;
    setNoRx(false);
    setReuse("ok");
  }, [open]);

  const reuseKey = JSON.stringify([rx.patient, rx.doctor, rx.rxDate, rx.rxRef]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the prescription's fields (reuseKey)
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      rxReuse(mode, rxToSend(rx), need)
        .then((v) => !cancelled && setReuse(v))
        .catch(() => undefined);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, mode, reuseKey, need, rx.repeat]);
  const reuseShown =
    problemCode === "RX_REUSED" && reuse === "ok" ? "block" : reuse;

  const update = (next: Partial<RxBlock>) => setRx({ ...rx, ...next });
  const patient = (next: Partial<RxBlock["patient"]>) =>
    update({ patient: { ...rx.patient, ...next } });
  const doctor = (next: Partial<RxBlock["doctor"]>) =>
    update({ doctor: { ...rx.doctor, ...next } });
  const confirm = (block: RxBlock = rx) =>
    onConfirm(rxConfirmKey(rxToSend(block), need));

  const required = need.level === "require";
  const blocked =
    problems.includes("narcoticLicence") || reuseShown === "block";
  const ready = problems.length === 0 && !blocked;
  // "প্রেসক্রিপশন নেই" is for a class that only asks (never a `require` one).
  const mayHaveNone = completing && need.level === "ask";
  // The reason chips only where "no prescription" is an answer (never for a `require` class).
  const showReasons = noRx && mayHaveNone;
  const fieldProblem = (p: RxProblem) =>
    completing && problems.includes(p) ? "true" : undefined;

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("title")}
      description={
        completing && need.kinds.length > 0
          ? t("forKinds", {
              kinds: need.kinds.map((k) => t(`kind.${k}`)).join(", "),
            })
          : t("intro")
      }
    >
      <div className="flex flex-col gap-3" data-testid="rx-sheet">
        {problems.includes("narcoticLicence") ? (
          <Notice tone="bad" icon={Ban} testId="rx-narcotic-blocked">
            {t("narcoticLicence")}
          </Notice>
        ) : null}
        {reuseShown === "block" ? (
          <Notice tone="bad" icon={Ban} testId="rx-reused-blocked">
            {t("reusedBlocked")}
          </Notice>
        ) : null}
        {reuseShown === "warn" ? (
          <Notice tone="warn" icon={AlertTriangle} testId="rx-reused-warning">
            {t("reusedWarning")}
          </Notice>
        ) : null}
        {problemCode === "RX_REQUIRED" && problems.length > 0 ? (
          <Notice tone="bad" icon={AlertTriangle} testId="rx-required">
            {t("required")}
          </Notice>
        ) : null}

        {showReasons ? (
          <div className="flex flex-col gap-2" data-testid="rx-reasons">
            <p className="text-sm text-muted-foreground">{t("reasonAsk")}</p>
            <div className="flex flex-wrap gap-1.5">
              {REASONS.map((r) => (
                <Button
                  key={r}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={problems.includes("narcoticLicence")}
                  onClick={() => {
                    const next = { ...rx, noRxReason: t(`reasons.${r}`) };
                    setRx(next);
                    confirm(next);
                  }}
                  data-testid={`rx-reason-${r}`}
                >
                  {t(`reasons.${r}`)}
                </Button>
              ))}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={() => setNoRx(false)}
            >
              {t("haveRx")}
            </Button>
          </div>
        ) : (
          <>
            <fieldset className="grid grid-cols-2 gap-2">
              <legend className="col-span-2 mb-1 text-sm font-medium">
                {t("patient")}
                {required ? " *" : ""}
              </legend>
              <Input
                className="col-span-2"
                placeholder={t("patientName")}
                aria-label={t("patientName")}
                value={rx.patient.name}
                onChange={(e) => patient({ name: e.target.value })}
                aria-invalid={fieldProblem("patientRequired")}
                maxLength={120}
                autoFocus
                data-testid="rx-patient-name"
              />
              <Input
                placeholder={t("age")}
                aria-label={t("age")}
                inputMode="numeric"
                value={
                  rx.patient.age === undefined ? "" : String(rx.patient.age)
                }
                onChange={(e) => {
                  const n = Number.parseInt(bnToEn(e.target.value), 10);
                  patient({
                    age:
                      Number.isFinite(n) && n >= 0 && n <= 150 ? n : undefined,
                  });
                }}
                data-testid="rx-patient-age"
              />
              <Input
                placeholder={t("phone")}
                aria-label={t("phone")}
                inputMode="tel"
                value={rx.patient.phone ?? ""}
                onChange={(e) => patient({ phone: e.target.value })}
                maxLength={30}
              />
            </fieldset>
            <fieldset className="grid grid-cols-2 gap-2">
              <legend className="col-span-2 mb-1 text-sm font-medium">
                {t("doctor")}
                {required ? " *" : ""}
              </legend>
              <Input
                className="col-span-2"
                placeholder={t("doctorName")}
                aria-label={t("doctorName")}
                value={rx.doctor.name}
                onChange={(e) => doctor({ name: e.target.value })}
                aria-invalid={fieldProblem("doctorRequired")}
                maxLength={120}
                data-testid="rx-doctor-name"
              />
              <Input
                placeholder={t("regNo")}
                aria-label={t("regNo")}
                value={rx.doctor.regNo ?? ""}
                onChange={(e) => doctor({ regNo: e.target.value })}
                aria-invalid={fieldProblem("regNoRequired")}
                maxLength={40}
                data-testid="rx-doctor-reg"
              />
              <Input
                placeholder={t("rxRef")}
                aria-label={t("rxRef")}
                value={rx.rxRef ?? ""}
                onChange={(e) => update({ rxRef: e.target.value })}
                aria-invalid={fieldProblem("rxDateRequired")}
                maxLength={60}
                data-testid="rx-ref"
              />
              <div className="col-span-2 flex items-center gap-2 text-sm text-muted-foreground">
                <label htmlFor="rx-date" className="shrink-0">
                  {t("rxDate")}
                  {need.narcotic ? " *" : ""}
                </label>
                <Input
                  id="rx-date"
                  type="date"
                  value={rx.rxDate ?? ""}
                  onChange={(e) =>
                    update({ rxDate: e.target.value || undefined })
                  }
                  aria-invalid={fieldProblem("rxDateRequired")}
                  className="h-9"
                  data-testid="rx-date"
                />
              </div>
            </fieldset>
            {need.psychotropic ? (
              <button
                type="button"
                aria-pressed={!!rx.repeat}
                onClick={() => update({ repeat: !rx.repeat })}
                className={cn(
                  "inline-flex items-center gap-1.5 self-start rounded-full border px-3 py-1 text-sm transition-colors",
                  rx.repeat
                    ? "border-primary bg-primary text-primary-foreground"
                    : "hover:bg-muted",
                )}
                data-testid="rx-repeat"
              >
                <Repeat className="size-3.5" aria-hidden />
                {t("repeat")}
              </button>
            ) : null}
          </>
        )}

        {showReasons ? null : (
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            {mayHaveNone && !rxBlockHasDetails(rx) ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => setNoRx(true)}
                disabled={problems.includes("narcoticLicence")}
                data-testid="rx-none"
              >
                <FileX2 aria-hidden />
                {t("noRx")}
              </Button>
            ) : null}
            {completing &&
            need.skippable &&
            !blocked &&
            !rxBlockHasDetails(rx) ? (
              <Button
                type="button"
                variant="outline"
                disabled={!ready}
                onClick={() => confirm()}
                data-testid="rx-skip"
              >
                {t("skip")}
              </Button>
            ) : null}
            <Button
              type="button"
              disabled={completing && !ready}
              onClick={() => (completing ? confirm() : onClose())}
              data-testid="rx-confirm"
            >
              {completing ? t("sell") : t("done")}
            </Button>
          </div>
        )}
        {completing && !ready && !blocked ? (
          <p className="text-xs text-destructive" role="alert">
            {problems.map((p) => t(`problem.${p}`)).join(" · ")}
          </p>
        ) : null}
        {!completing ? (
          <p className="text-xs text-muted-foreground">{t("keyHint")}</p>
        ) : null}
      </div>
    </ResponsiveDialog>
  );
}

function Notice({
  tone,
  icon: Icon,
  testId,
  children,
}: {
  tone: "bad" | "warn";
  icon: typeof Ban;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border p-2.5 text-sm",
        tone === "bad"
          ? "border-destructive/40 bg-destructive/10 text-destructive"
          : "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300",
      )}
      role="alert"
      data-testid={testId}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{children}</span>
    </div>
  );
}
