"use client";

import { MoreVertical } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { MoneyField } from "@/components/pos/money-field";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useCommand, useRecord } from "@/data/hooks";
import type { Batch, Product, Purchase } from "@/db/local/types";
import {
  useExpiryText,
  useProductBatches,
  useShopToday,
} from "@/hooks/use-batches";
import { usePackQty } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { mrpRaiseVerdict } from "@/lib/batch-checks";
import {
  avgCost,
  batchIdentity,
  batchIdFor,
  extendsExpiry,
  fefoCompare,
  poolQty,
  quarantineBatchId,
} from "@/lib/batches";
import {
  CLEARANCE_MAX_DAYS,
  clearanceBpOf,
  clearanceProblem,
} from "@/lib/clearance";
import { addDays, expiryState, isExpired, parseExpiry } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { mrpOf } from "@/lib/packs";
import { cn } from "@/lib/utils";
import { WRITE_OFF_REASONS } from "@/schemas/batch";
import { PackQtyInput } from "./pack-qty-input";

type ActionKind =
  | "quarantine"
  | "activate"
  | "partial"
  | "mrp"
  | "clearance"
  | "transfer"
  | "merge"
  | "correct"
  | "writeOff";

interface Action {
  kind: ActionKind;
  /** null: the pool (stock in no batch). */
  batch: Batch | null;
}

/**
 * A medicine's batches (Product view → ব্যাচ): what each holds, its expiry, MRP and (for those who
 * may see costs) average cost, and what can be done to it: set aside (quarantine) all or part of
 * it, sell it again, lower or raise its MRP, move stock to another batch, merge, correct a wrong
 * batch no. or expiry, or write it off. Only for a product that keeps batches.
 */
export function ProductBatches({ product }: { product: Product }) {
  const t = useTranslations("pharmacy.batches");
  const f = useFormat();
  const packQty = usePackQty();
  const expiryText = useExpiryText();
  const { role } = useProfile();
  const today = useShopToday();
  const batches = useProductBatches(product.id);
  const [action, setAction] = useState<Action | null>(null);
  const [showMerged, setShowMerged] = useState(false);
  const mayAdjust = can(role, "stock.adjust");
  const seeCost = can(role, "purchasePrice.view");

  if (!batches)
    return <Skeleton className="h-32 w-full" data-testid="batches-loading" />;
  const current = batches.filter((b) => b.status !== "merged");
  const merged = batches.filter((b) => b.status === "merged");
  const pool = poolQty(product, current);
  const list = [...current].sort(fefoCompare);

  return (
    <Card data-testid="product-batches">
      <CardHeader>
        <CardTitle className="text-base">{t("title")}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {list.length === 0 && pool === 0 ? (
          <p className="text-sm text-muted-foreground">{t("empty")}</p>
        ) : null}
        <ul className="divide-y" data-testid="batch-list">
          {list.map((b) => {
            const state = expiryState(b.expiry, today);
            const anchor = mrpOf(b);
            const clearance = clearanceBpOf(b, today);
            return (
              <li
                key={b.id}
                className="flex items-start gap-3 py-2 text-sm"
                data-testid="batch-row"
                data-batch-id={b.id}
              >
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 font-medium">
                    <span className="font-mono">
                      {b.batchNo || t("noBatchNo")}
                    </span>
                    <span
                      className={cn(
                        "text-xs font-normal",
                        state === "near" && "text-amber-600",
                        state === "expired" && "text-destructive",
                      )}
                    >
                      {t("expiry")} {expiryText(b.expiry)}
                    </span>
                    {state === "expired" ? (
                      <Badge variant="destructive">{t("expired")}</Badge>
                    ) : null}
                    {b.status !== "active" ? (
                      <Badge variant="secondary">
                        {t(`status.${b.status}` as never)}
                      </Badge>
                    ) : null}
                    {clearance > 0 ? (
                      <Badge
                        variant="outline"
                        className="border-emerald-600/50 text-emerald-700 dark:text-emerald-400"
                        data-testid="batch-clearance"
                      >
                        {t("clearanceBadge", {
                          value: f.number(clearance / 100),
                          until: f.date(`${b.clearance?.until}T12:00:00Z`),
                        })}
                      </Badge>
                    ) : null}
                    {b.stub ? (
                      <Badge variant="outline">{t("stub")}</Badge>
                    ) : null}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {anchor
                      ? `${t("mrp")} ${f.money(anchor.mrp)}${
                          anchor.mrpPer > 1
                            ? ` / ${packQty(anchor.mrpPer * 1000, product)}`
                            : ""
                        }`
                      : t("noMrp")}
                    {seeCost
                      ? ` · ${t("avgCost")} ${f.money(
                          Math.round(avgCost(b, product.purchasePrice)),
                        )}`
                      : ""}
                  </p>
                </div>
                <span
                  className={cn(
                    "shrink-0 text-end font-semibold",
                    b.qty < 0 && "text-destructive",
                  )}
                  data-testid="batch-qty"
                >
                  {packQty(b.qty, product)}
                </span>
                {mayAdjust ? (
                  <BatchMenu
                    batch={b}
                    expired={state === "expired"}
                    // Near expiry (or one it still has, to change or take off).
                    clearable={
                      b.status === "active" &&
                      state !== "expired" &&
                      ((state === "near" && b.qty > 0) || !!b.clearance)
                    }
                    onAction={setAction}
                  />
                ) : null}
              </li>
            );
          })}
          {pool !== 0 ? (
            <li
              className="flex items-start gap-3 py-2 text-sm"
              data-testid="pool-row"
            >
              <div className="min-w-0 flex-1">
                <p className="font-medium">{t("pool")}</p>
                <p className="text-xs text-muted-foreground">{t("poolHint")}</p>
              </div>
              <span
                className={cn(
                  "shrink-0 font-semibold",
                  pool < 0 && "text-destructive",
                )}
              >
                {packQty(pool, product)}
              </span>
              {mayAdjust && pool > 0 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setAction({ kind: "transfer", batch: null })}
                >
                  {t("moveToBatch")}
                </Button>
              ) : null}
            </li>
          ) : null}
        </ul>
        {merged.length > 0 ? (
          <button
            type="button"
            className="self-start text-xs text-primary hover:underline"
            onClick={() => setShowMerged((v) => !v)}
          >
            {showMerged
              ? t("hideMerged")
              : t("showMerged", { n: f.integer(merged.length) })}
          </button>
        ) : null}
        {showMerged ? (
          <ul className="text-xs text-muted-foreground">
            {merged.map((b) => (
              <li key={b.id}>
                <span className="font-mono">{b.batchNo || t("noBatchNo")}</span>{" "}
                · {expiryText(b.expiry)} → {t("status.merged")}
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
      <BatchActionDialog
        product={product}
        batches={current}
        action={action}
        today={today}
        onClose={() => setAction(null)}
      />
    </Card>
  );
}

function BatchMenu({
  batch,
  expired,
  clearable,
  onAction,
}: {
  batch: Batch;
  expired: boolean;
  clearable: boolean;
  onAction: (a: Action) => void;
}) {
  const t = useTranslations("pharmacy.batches");
  const item = (kind: ActionKind) => (
    <DropdownMenuItem
      onSelect={() => onAction({ kind, batch })}
      data-testid={`batch-action-${kind}`}
    >
      {t(`actions.${kind}` as never)}
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("actionsLabel")}
          data-testid="batch-menu"
        >
          <MoreVertical aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {batch.status === "active" ? item("quarantine") : item("activate")}
        {batch.status === "active" && batch.qty > 0 ? item("partial") : null}
        {item("mrp")}
        {clearable ? item("clearance") : null}
        {batch.qty > 0 ? item("transfer") : null}
        {item("merge")}
        {item("correct")}
        {batch.qty > 0 || expired ? item("writeOff") : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The dialog for one action on a batch (or on the pool). */
function BatchActionDialog({
  product,
  batches,
  action,
  today,
  onClose,
}: {
  product: Product;
  batches: Batch[];
  action: Action | null;
  today: string;
  onClose: () => void;
}) {
  const t = useTranslations("pharmacy.batches");
  const title = action
    ? t(
        `actions.${action.kind === "transfer" && !action.batch ? "fromPool" : action.kind}` as never,
      )
    : "";
  return (
    <ResponsiveDialog
      open={!!action}
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description={
        action?.batch
          ? `${product.name} · ${action.batch.batchNo || t("noBatchNo")}`
          : product.name
      }
    >
      {action ? (
        <ActionForm
          key={`${action.kind}:${action.batch?.id ?? "pool"}`}
          product={product}
          batches={batches}
          action={action}
          today={today}
          onDone={onClose}
        />
      ) : null}
    </ResponsiveDialog>
  );
}

function ActionForm({
  product,
  batches,
  action,
  today,
  onDone,
}: {
  product: Product;
  batches: Batch[];
  action: Action;
  today: string;
  onDone: () => void;
}) {
  const t = useTranslations("pharmacy.batches");
  const tc = useTranslations("common");
  const f = useFormat();
  const run = useCommand();
  const refusal = useRefusalText();
  const expiryText = useExpiryText();
  const packQty = usePackQty();
  const { role, storeId } = useProfile();
  const owner = can(role, "settings.manage");
  const source = action.batch;
  const anchor = source ? mrpOf(source) : mrpOf(product);
  const holds = source ? source.qty : poolQty(product, batches);

  const [qty, setQty] = useState(
    action.kind === "merge" ? Math.max(0, holds) : 0,
  );
  const [target, setTarget] = useState<string>("");
  const [mrp, setMrp] = useState<number | null>(anchor?.mrp ?? null);
  const [reason, setReason] = useState("");
  const [writeOffReason, setWriteOffReason] = useState<string>(
    source && isExpired(source.expiry, today) ? "expired" : "damaged",
  );
  const [batchNo, setBatchNo] = useState(source?.batchNo ?? "");
  // A clearance runs, unless said otherwise, as long as the batch may be sold (at most 90 days).
  const latest = addDays(today, CLEARANCE_MAX_DAYS);
  const lastDay = source && source.expiry < latest ? source.expiry : latest;
  const [clearanceBp, setClearanceBp] = useState<number | null>(
    source?.clearance?.bp ?? null,
  );
  const [until, setUntil] = useState(
    source?.clearance && source.clearance.until >= today
      ? source.clearance.until
      : lastDay,
  );
  const clearanceIssue =
    action.kind === "clearance" && source && clearanceBp !== null
      ? clearanceProblem({ bp: clearanceBp, until }, source, today)
      : null;
  const [expiryInput, setExpiryInput] = useState("");
  const [saving, setSaving] = useState(false);
  // A manager may raise the MRP within 24 h of the purchase that created the batch (a typo fixed
  // while the owner is away, plan §9.6), with a reason: the handlers' own rule (mrpRaiseVerdict).
  const fixable =
    action.kind === "mrp" &&
    !owner &&
    can(role, "stock.adjust") &&
    can(role, "purchase.manage") &&
    !!source?.firstPurchaseId;
  const creating = useRecord(
    "purchases",
    fixable ? (source?.firstPurchaseId ?? null) : null,
  ).record as Purchase | undefined;
  const managerFix =
    fixable &&
    mrpRaiseVerdict({
      isOwner: false,
      isManager: true,
      purchaseCreatedAt:
        creating && creating.status !== "voided" ? creating.createdAt : null,
      now: new Date().toISOString(),
      reason: "-",
    }) === "ok";

  // Where stock can go: the other batches of the product (not the source), and the pool.
  const targets = batches.filter(
    (b) => b.id !== source?.id && b.status !== "merged",
  );
  const targetBatch = targets.find((b) => b.id === target);
  // Moving stock to a batch that expires later (or making expired stock sellable) is an owner's call:
  // the handlers' own rule (extendsExpiry), so the dialog never allows what the save refuses.
  const extends_ = isOwnersMove(source, target, targetBatch, today);

  const parsedExpiry =
    expiryInput.trim() === ""
      ? null
      : parseExpiry(expiryInput, { kind: "expiry", today });
  const expiryError = parsedExpiry !== null && typeof parsedExpiry !== "string";

  async function save(removeClearance = false) {
    setSaving(true);
    try {
      const id = newId();
      switch (action.kind) {
        case "clearance":
          if (!source || (!removeClearance && clearanceBp === null)) return;
          await run(
            "batch.update",
            {
              batchId: source.id,
              productId: product.id,
              changes: {
                clearance: removeClearance
                  ? null
                  : { bp: clearanceBp as number, until },
              },
              reason,
            },
            { baseVersion: source.version },
          );
          break;
        case "quarantine":
        case "activate":
          if (!source) return;
          await run(
            "batch.update",
            {
              batchId: source.id,
              productId: product.id,
              changes: {
                status: action.kind === "quarantine" ? "quarantined" : "active",
              },
              reason,
            },
            { baseVersion: source.version },
          );
          break;
        case "mrp":
          if (!source || mrp === null || mrp <= 0) return;
          await run(
            "batch.update",
            {
              batchId: source.id,
              productId: product.id,
              changes: { mrp, mrpPer: anchor?.mrpPer ?? 1 },
              reason,
              // A raise by a manager is their 24 h fix (lowering needs none).
              ...(managerFix && raising ? { mrpFix: true } : {}),
            },
            { baseVersion: source.version },
          );
          break;
        case "partial": {
          if (!source || qty <= 0) return;
          const twinId = quarantineBatchId(storeId, product.id, source.id);
          const exists = batches.some((b) => b.id === twinId);
          await run("batch.transfer", {
            id,
            productId: product.id,
            fromBatchId: source.id,
            toBatchId: twinId,
            ...(exists
              ? {}
              : {
                  newBatch: {
                    batchId: twinId,
                    batchNo: source.batchNo,
                    expiry: source.expiry,
                    mfgDate: source.mfgDate ?? null,
                    ...(anchor ? anchor : {}),
                    ...(source.boxBase ? { boxBase: source.boxBase } : {}),
                    quarantineOf: source.id,
                    status: "quarantined" as const,
                  },
                }),
            qty,
            reason: "quarantine",
            note: reason,
          });
          break;
        }
        case "transfer":
          if (qty <= 0 || target === "" || (target === "pool" && !source))
            return;
          await run("batch.transfer", {
            id,
            productId: product.id,
            fromBatchId: source?.id ?? null,
            toBatchId: target === "pool" ? null : target,
            qty,
            reason: "transfer",
            note: reason,
          });
          break;
        case "merge":
          if (!source || !targetBatch) return;
          await run("batch.merge", {
            id,
            productId: product.id,
            fromBatchId: source.id,
            toBatchId: targetBatch.id,
            reason: "merge",
            note: reason,
          });
          break;
        case "correct": {
          // The right batch no. and expiry: a batch of their own, and everything moves into it.
          if (!source || typeof parsedExpiry !== "string") return;
          const key = batchIdentity({ batchNo, expiry: parsedExpiry });
          const toId = batchIdFor(storeId, product.id, key);
          if (toId === source.id) return onDone();
          const exists = batches.some((b) => b.id === toId);
          await run("batch.merge", {
            id,
            productId: product.id,
            fromBatchId: source.id,
            toBatchId: toId,
            ...(exists
              ? {}
              : {
                  newBatch: {
                    batchId: toId,
                    batchNo: batchNo.trim().toUpperCase(),
                    expiry: parsedExpiry,
                    mfgDate: source.mfgDate ?? null,
                    ...(anchor ? anchor : {}),
                    ...(source.boxBase ? { boxBase: source.boxBase } : {}),
                  },
                }),
            reason: "correction",
            note: reason,
          });
          break;
        }
        case "writeOff":
          if (!source || qty <= 0) return;
          await run("stock.adjust", {
            id,
            productId: product.id,
            movementId: `${id}:m0`,
            type: "damage",
            qtyDelta: -qty,
            note: reason,
            batchId: source.id,
            reason: writeOffReason,
          });
          break;
      }
      toast.success(t("saved"));
      onDone();
    } catch (error) {
      toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  const needsQty =
    action.kind === "partial" ||
    action.kind === "transfer" ||
    action.kind === "writeOff";
  const raising =
    action.kind === "mrp" && !!anchor && mrp !== null && mrp > anchor.mrp;
  const canSave =
    !saving &&
    (!needsQty || (qty > 0 && qty <= Math.max(0, holds))) &&
    (action.kind !== "clearance" ||
      (clearanceBp !== null && until !== "" && !clearanceIssue)) &&
    (action.kind !== "transfer" || target !== "") &&
    (action.kind !== "merge" || !!targetBatch) &&
    (!extends_ || owner) &&
    (action.kind !== "mrp" ||
      (mrp !== null &&
        mrp > 0 &&
        (!raising || ((owner || managerFix) && reason.trim() !== "")))) &&
    (action.kind !== "correct" ||
      (typeof parsedExpiry === "string" &&
        (owner || parsedExpiry <= (source?.expiry ?? ""))));

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) void save();
      }}
    >
      <FieldGroup>
        <p className="text-sm text-muted-foreground">
          {t(
            `help.${action.kind === "transfer" && !source ? "fromPool" : action.kind}` as never,
          )}
        </p>
        <p className="text-sm">
          {t("holds", { value: packQty(holds, product) })}
          {source ? ` · ${t("expiry")} ${expiryText(source.expiry)}` : ""}
        </p>

        {needsQty ? (
          <Field>
            <FieldLabel>{t("qty")}</FieldLabel>
            <PackQtyInput
              product={product}
              value={qty}
              onValue={setQty}
              max={Math.max(0, holds)}
              aria-label={t("qty")}
              testId="batch-action-qty"
            />
          </Field>
        ) : null}

        {action.kind === "transfer" || action.kind === "merge" ? (
          <Field>
            <FieldLabel>{t("target")}</FieldLabel>
            <Select value={target} onValueChange={setTarget}>
              <SelectTrigger className="w-full" data-testid="batch-target">
                <SelectValue placeholder={t("chooseTarget")} />
              </SelectTrigger>
              <SelectContent>
                {targets.map((b) => (
                  <SelectItem key={b.id} value={b.id}>
                    {(b.batchNo || t("noBatchNo")) +
                      ` · ${expiryText(b.expiry)} · ${packQty(b.qty, product)}`}
                  </SelectItem>
                ))}
                {action.kind === "transfer" && source ? (
                  <SelectItem value="pool">{t("pool")}</SelectItem>
                ) : null}
              </SelectContent>
            </Select>
            {extends_ && !owner ? (
              <p className="text-xs text-destructive">{t("ownerOnlyLater")}</p>
            ) : extends_ ? (
              <p className="text-xs text-amber-600">{t("laterExpiry")}</p>
            ) : null}
          </Field>
        ) : null}

        {action.kind === "mrp" ? (
          <Field>
            <FieldLabel>
              {t("newMrp")}
              {anchor && anchor.mrpPer > 1
                ? ` / ${packQty(anchor.mrpPer * 1000, product)}`
                : ""}
            </FieldLabel>
            <MoneyField
              value={mrp}
              onValue={setMrp}
              aria-label={t("newMrp")}
              data-testid="batch-mrp"
            />
            {raising && !owner && managerFix ? (
              <p
                className="text-xs text-amber-600"
                data-testid="mrp-fix-manager"
              >
                {t("mrpFixManager")}
              </p>
            ) : raising && !owner ? (
              <p className="text-xs text-destructive">{t("mrpUpOwner")}</p>
            ) : raising ? (
              <p className="text-xs text-amber-600">{t("mrpUpReason")}</p>
            ) : null}
            {anchor ? (
              <p className="text-xs text-muted-foreground">
                {t("mrpNow", { value: f.money(anchor.mrp) })}
              </p>
            ) : null}
          </Field>
        ) : null}

        {action.kind === "clearance" ? (
          <>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="clearance-percent">
                  {t("clearancePercent")}
                </FieldLabel>
                {/* Basis points are hundredths of a percent: the money box reads "20" as 2000. */}
                <MoneyField
                  id="clearance-percent"
                  value={clearanceBp}
                  onValue={setClearanceBp}
                  autoFocus
                  data-testid="clearance-percent"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="clearance-until">
                  {t("clearanceUntil")}
                </FieldLabel>
                <Input
                  id="clearance-until"
                  type="date"
                  value={until}
                  min={today}
                  max={lastDay}
                  onChange={(e) => setUntil(e.target.value)}
                  data-testid="clearance-until"
                />
              </Field>
            </div>
            {clearanceIssue ? (
              <p className="text-xs text-destructive" role="alert">
                {t(`clearanceProblem.${clearanceIssue}`)}
              </p>
            ) : null}
            {source?.clearance ? (
              <Button
                type="button"
                variant="outline"
                className="self-start text-destructive"
                disabled={saving}
                onClick={() => void save(true)}
                data-testid="clearance-remove"
              >
                {t("clearanceRemove")}
              </Button>
            ) : null}
          </>
        ) : null}

        {action.kind === "correct" ? (
          <>
            <Field>
              <FieldLabel htmlFor="correct-batch">{t("batchNo")}</FieldLabel>
              <Input
                id="correct-batch"
                value={batchNo}
                maxLength={40}
                onChange={(e) => setBatchNo(e.target.value.toUpperCase())}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="correct-expiry">
                {t("expiryMmYy")}
              </FieldLabel>
              <Input
                id="correct-expiry"
                value={expiryInput}
                placeholder="07/27"
                inputMode="numeric"
                onChange={(e) => setExpiryInput(e.target.value)}
                aria-invalid={expiryError}
              />
              {expiryError ? (
                <p className="text-xs text-destructive">{t("expiryInvalid")}</p>
              ) : typeof parsedExpiry === "string" &&
                source &&
                parsedExpiry > source.expiry &&
                !owner ? (
                <p className="text-xs text-destructive">
                  {t("ownerOnlyLater")}
                </p>
              ) : null}
            </Field>
          </>
        ) : null}

        {action.kind === "writeOff" ? (
          <Field>
            <FieldLabel>{t("writeOffReason")}</FieldLabel>
            <Select value={writeOffReason} onValueChange={setWriteOffReason}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WRITE_OFF_REASONS.map((r) => (
                  <SelectItem key={r} value={r}>
                    {t(`writeOffReasons.${r}` as never)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : null}

        <Field>
          <FieldLabel htmlFor="batch-reason">
            {raising ? t("reasonRequired") : t("note")}
          </FieldLabel>
          <Input
            id="batch-reason"
            value={reason}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
          />
        </Field>

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={onDone}>
            {tc("cancel")}
          </Button>
          <Button
            type="submit"
            disabled={!canSave}
            data-testid="batch-action-save"
          >
            {tc("save")}
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
}

/**
 * Whether moving stock from `source` to `target` ("pool", a batch id, or "" for none chosen) is
 * the owner's: the same rule the handlers apply (extendsExpiry; the pool counts as no batch).
 */
export function isOwnersMove(
  source: Pick<Batch, "expiry"> | undefined | null,
  target: string,
  targetBatch: Pick<Batch, "expiry"> | undefined,
  today: string,
): boolean {
  if (!source) return false;
  if (target === "pool") return extendsExpiry(source, null, today);
  return !!targetBatch && extendsExpiry(source, targetBatch, today);
}
