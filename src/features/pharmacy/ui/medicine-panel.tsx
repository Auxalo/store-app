"use client";

import {
  Ban,
  CheckCircle2,
  Link2,
  Link2Off,
  Pill,
  Repeat,
  ShieldCheck,
  Snowflake,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useCommand } from "@/data/hooks";
import type { Product } from "@/db/local/types";
import { bannedOverrideActive, effectiveRx } from "@/lib/catalog";
import { medFormById, medFormName } from "@/lib/med-forms";
import { usePreferences } from "@/stores/preferences";
import type { CatalogHit } from "../catalog/search";
import { BannedOkDialog } from "./banned-ok-dialog";
import {
  CatalogStatusBadge,
  CustomBadge,
  RxBadge,
  useCatalogStatus,
} from "./catalog-ui";
import { CatalogUpdateCard } from "./catalog-updates";
import { LinkDialog } from "./link-dialog";
import {
  useCounterRule,
  useLinkedCatalog,
  usePharmacyRecord,
} from "./medicine-records";
import { RebaseDialog } from "./rebase-dialog";

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-end font-medium">{children}</dd>
    </div>
  );
}

/**
 * A medicine's catalog side on its page (pharmacy): the catalog medicine it is linked to (or the
 * grey "তালিকায় নেই"), its class, cold chain and rack; the counter rule (banned with the owner's
 * "যাচাই করেছি, বৈধ", recalled batches, suspended); a quick-added medicine waiting for a manager;
 * and the actions: link / unlink, change the counting unit (rebase).
 */
export function MedicinePanel({ product }: { product: Product }) {
  const t = useTranslations("pharmacy.medicine");
  const tr = useTranslations("pharmacy.catalog.rx");
  const { role } = useProfile();
  const locale = usePreferences((s) => s.locale);
  const router = useRouter();
  const run = useCommand();
  const refusal = useRefusalText();
  const progress = useCatalogStatus();
  const ph = usePharmacyRecord(product.id);
  const linked = useLinkedCatalog(ph?.catalogId);
  const { rule, item, version } = useCounterRule(ph);
  const [linking, setLinking] = useState(false);
  const [rebasing, setRebasing] = useState<{ hit: CatalogHit | null } | null>(
    null,
  );
  const [askingOk, setAskingOk] = useState(false);
  const [saving, setSaving] = useState(false);
  const canEdit = can(role, "product.edit");
  const owner = can(role, "settings.manage");

  if (ph === undefined) return null;
  const isMedicine = !!ph || !!product.trackBatch;
  if (!isMedicine && !canEdit) return null;

  const rx = effectiveRx(linked?.item.rx, ph?.rxClass);
  const knownForm = linked?.form ?? medFormById(ph?.formId);
  const form = knownForm ? medFormName(knownForm, locale) : ph?.form;
  const generic = ph?.generic || linked?.item.genericText;
  const company = ph?.company || linked?.company?.name;
  const strength = ph?.strength || linked?.item.strength;
  const overrideOn = bannedOverrideActive(ph?.bannedOk, progress.version);

  async function update(pharmacy: Record<string, unknown>, done: string) {
    setSaving(true);
    try {
      await run(
        "medicine.update",
        { id: product.id, pharmacy },
        { baseVersion: product.version },
      );
      toast.success(done);
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card data-testid="medicine-panel">
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <Pill className="size-4 text-primary" aria-hidden />
          {t("title")}
        </CardTitle>
        <span className="flex flex-wrap items-center justify-end gap-1">
          {ph && !ph.catalogId ? <CustomBadge /> : null}
          <CatalogStatusBadge status={item?.status} />
          <RxBadge rx={ph ? rx : null} />
          {ph?.coldChain ||
          (ph?.coldChain === undefined && linked?.item.coldChain) ? (
            <Snowflake
              className="size-4 text-sky-600"
              aria-label={t("coldChain")}
            />
          ) : null}
        </span>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {ph?.catalogId ? <CatalogUpdateCard product={product} /> : null}
        {product.replacedBy ? (
          <p
            className="rounded-lg bg-muted p-3 text-sm"
            data-testid="replaced-by"
          >
            {t("replaced")}{" "}
            <Link
              href={`/products/view?id=${product.replacedBy}`}
              className="font-medium text-primary hover:underline"
            >
              {t("openNew")}
            </Link>
          </p>
        ) : null}

        {ph?.review ? (
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
            data-testid="medicine-review"
          >
            <span className="min-w-0 flex-1">{t("reviewBody")}</span>
            {canEdit ? (
              <Button
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => void update({ review: false }, t("reviewDone"))}
                data-testid="medicine-reviewed"
              >
                <CheckCircle2 aria-hidden />
                {t("reviewOk")}
              </Button>
            ) : null}
          </div>
        ) : null}

        {rule === "banned" ? (
          <div
            className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm"
            role="alert"
            data-testid="medicine-banned"
          >
            <p className="flex items-center gap-2 font-medium text-destructive">
              <Ban className="size-4" aria-hidden />
              {t("bannedTitle")}
            </p>
            <p>{t("bannedBody")}</p>
            {owner ? (
              <Button
                size="sm"
                variant="outline"
                className="self-start"
                onClick={() => setAskingOk(true)}
                data-testid="medicine-banned-ok"
              >
                <ShieldCheck aria-hidden />
                {t("bannedOk")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {overrideOn && ph?.bannedOk ? (
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg bg-muted p-3 text-sm"
            data-testid="medicine-banned-ok-on"
          >
            <span className="min-w-0 flex-1">
              {t("bannedOkOn", { reason: ph.bannedOk.reason })}
            </span>
            {owner ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() =>
                  void update({ bannedOk: null }, t("bannedOkCleared"))
                }
              >
                {t("bannedOkClear")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {rule === "recalledBatches" && item?.recallBatchKeys?.length ? (
          <p
            className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
            data-testid="medicine-recalled"
          >
            {t("recalledBody", { batches: item.recallBatchKeys.join(", ") })}
          </p>
        ) : null}

        <dl className="divide-y">
          {linked ? (
            <Row label={t("linkedTo")}>{linked.name}</Row>
          ) : ph?.catalogId && linked === null ? (
            <Row label={t("linkedTo")}>{t("notDownloaded")}</Row>
          ) : null}
          {generic ? <Row label={t("generic")}>{generic}</Row> : null}
          {strength ? <Row label={t("strength")}>{strength}</Row> : null}
          {form ? <Row label={t("form")}>{form}</Row> : null}
          {company ? <Row label={t("company")}>{company}</Row> : null}
          {ph ? <Row label={t("rxClass")}>{tr(rx)}</Row> : null}
          {ph?.shelf ? <Row label={t("shelf")}>{ph.shelf}</Row> : null}
        </dl>

        {canEdit && !product.replacedBy ? (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setLinking(true)}
              data-testid="medicine-link"
            >
              <Link2 aria-hidden />
              {ph?.catalogId ? t("changeLink") : t("link")}
            </Button>
            {ph?.catalogId ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => void update({ catalogId: null }, t("unlinked"))}
                data-testid="medicine-unlink"
              >
                <Link2Off aria-hidden />
                {t("unlink")}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setRebasing({ hit: null })}
              data-testid="medicine-rebase"
            >
              <Repeat aria-hidden />
              {t("changeUnit")}
            </Button>
          </div>
        ) : null}
      </CardContent>

      <LinkDialog
        product={product}
        open={linking}
        onClose={() => setLinking(false)}
        onRebase={(hit) => setRebasing({ hit })}
      />
      <RebaseDialog
        product={rebasing ? product : null}
        hit={rebasing?.hit}
        onClose={() => setRebasing(null)}
        onDone={(id) => router.push(`/products/view?id=${id}`)}
      />
      <BannedOkDialog
        product={product}
        catalogVersion={version}
        open={askingOk}
        onClose={() => setAskingOk(false)}
      />
    </Card>
  );
}
