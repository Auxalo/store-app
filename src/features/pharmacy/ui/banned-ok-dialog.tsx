"use client";

import { Loader2, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useCommand } from "@/data/hooks";

/**
 * The owner's "যাচাই করেছি, বৈধ" (checked, legal) on a medicine the catalog marks banned (plan §4.7):
 * with a reason (kept on the record, with who and when, and in the audit log), it may be sold until
 * the next catalog version. Saved as `medicine.update` (owner only: the handlers check it).
 */
export function BannedOkDialog({
  product,
  catalogVersion,
  open,
  onClose,
}: {
  product: { id: string; name: string; version?: number };
  /** The live catalog version: the override holds for it only. */
  catalogVersion: number | null;
  open: boolean;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.medicine");
  const tc = useTranslations("common");
  const run = useCommand();
  const refusal = useRefusalText();
  const id = useId();
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open) {
      setReason("");
      setTried(false);
    }
  }, [open]);

  async function save() {
    setTried(true);
    if (!reason.trim() || catalogVersion === null || saving) return;
    setSaving(true);
    try {
      await run(
        "medicine.update",
        {
          id: product.id,
          pharmacy: { bannedOk: { v: catalogVersion, reason: reason.trim() } },
        },
        { baseVersion: product.version },
      );
      toast.success(t("bannedOkSaved"));
      onClose();
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && !saving && onClose()}
      title={t("bannedOk")}
      description={product.name}
    >
      <form
        className="flex flex-col gap-3"
        data-testid="banned-ok"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <p className="text-sm text-muted-foreground">{t("bannedOkHint")}</p>
        <label htmlFor={id} className="text-sm font-medium">
          {t("reason")}
        </label>
        <Textarea
          id={id}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={200}
          aria-invalid={tried && !reason.trim()}
          data-testid="banned-ok-reason"
        />
        {tried && !reason.trim() ? (
          <p className="text-xs text-destructive">{t("reasonRequired")}</p>
        ) : null}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={saving}
          >
            {tc("cancel")}
          </Button>
          <Button type="submit" disabled={saving} data-testid="banned-ok-save">
            {saving ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : (
              <ShieldCheck aria-hidden />
            )}
            {t("bannedOk")}
          </Button>
        </div>
      </form>
    </ResponsiveDialog>
  );
}
