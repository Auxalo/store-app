"use client";

import { Loader2, PackagePlus, Snowflake } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { MoneyField } from "@/components/pos/money-field";
import { refusalCode } from "@/components/returns/void-reason";
import { useRefusalText } from "@/components/shared/refusal-text";
import { ResponsiveDialog } from "@/components/shared/responsive-dialog";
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
import { useCommand, useList } from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import type { PharmacyProduct, Product } from "@/db/local/types";
import {
  loadProductsOf,
  useProductsOf,
  useShopToday,
} from "@/hooks/use-batches";
import { useUnits } from "@/hooks/use-units";
import { batchIdentity, batchIdFor } from "@/lib/batches";
import {
  findDuplicateMedicine,
  needsPackSuffix,
  packSuffix,
  RX_CLASSES,
  type RxClass,
  rxRank,
  stripBaseOf,
} from "@/lib/catalog";
import { NO_EXPIRY, parseExpiry } from "@/lib/expiry";
import { newId } from "@/lib/ids";
import { medFormName } from "@/lib/med-forms";
import { bnToEn } from "@/lib/numerals";
import {
  derivedSellingPrice,
  mrpProblem,
  type PackLevel,
  packProblem,
} from "@/lib/packs";
import { parseQty } from "@/lib/qty";
import type { UnitCode } from "@/lib/units";
import { usePreferences } from "@/stores/preferences";
import { medicineDraft } from "../catalog/facts";
import type { CatalogHit } from "../catalog/search";
import { CatalogStatusBadge, catalogSubline, RxBadge } from "./catalog-ui";

/**
 * "দোকানে যোগ করুন" (plan §4.6): a catalog medicine becomes a shop product. Prefilled from the
 * catalog (name "{brand} {strength} {form}", base unit from the form, aliases, class, cold chain);
 * the person confirms the pack ("১ বক্স = [১০] পাতা × [১০] ট্যাব") and the MRP printed on it, and
 * may say what is on the shelf now (qty + expiry: opening stock).
 *
 * A manager (product.create) saves `medicine.create`; a cashier at the counter (sale.create only)
 * saves `medicine.quickAdd`: no class or shelf, marked for a manager to check. The same catalog
 * medicine with the same strip size opens the product that is already there.
 */

type MrpFor = "base" | "strip" | "box";

const countOf = (v: string) => {
  const s = bnToEn(v.trim());
  return /^\d+$/.test(s) ? Number.parseInt(s, 10) : 0;
};
const countText = (n: number | undefined) => (n && n > 1 ? String(n) : "");

/** The pack the boxes describe: a strip of base units and a box of strips (or of base units). */
export function packsOf(
  splittable: boolean,
  strip: number,
  box: number,
): PackLevel[] {
  const packs: PackLevel[] = [];
  if (splittable && strip > 1) packs.push({ unit: "strip", base: strip });
  if (box > 1)
    packs.push({
      unit: "box",
      base: splittable && strip > 1 ? strip * box : box,
    });
  return packs;
}

export const mrpPerFor = (mrpFor: MrpFor, packs: readonly PackLevel[]) =>
  mrpFor === "base" ? 1 : (packs.find((l) => l.unit === mrpFor)?.base ?? 1);

export interface AddToShopSheetProps {
  /** The catalog medicine (null: closed). */
  hit: CatalogHit | null;
  onClose: () => void;
  /** Saved (or already there): the product, to add to the cart or the purchase. */
  onDone: (product: Product) => void;
  /** Force the cashier's quick add (default: by permission). */
  quick?: boolean;
}

export function AddToShopSheet({
  hit,
  onClose,
  onDone,
  quick,
}: AddToShopSheetProps) {
  const t = useTranslations("pharmacy.addToShop");
  const { role } = useProfile();
  const isQuick = quick ?? !can(role, "product.create");
  return (
    <ResponsiveDialog
      open={!!hit}
      onOpenChange={(open) => !open && onClose()}
      title={isQuick ? t("quickTitle") : t("title")}
      description={isQuick ? t("quickHint") : undefined}
      wide
    >
      {hit ? (
        <AddToShopForm
          key={hit.item.id}
          hit={hit}
          quick={isQuick}
          onClose={onClose}
          onDone={onDone}
        />
      ) : null}
    </ResponsiveDialog>
  );
}

function AddToShopForm({
  hit,
  quick,
  onClose,
  onDone,
}: {
  hit: CatalogHit;
  quick: boolean;
  onClose: () => void;
  onDone: (product: Product) => void;
}) {
  const t = useTranslations("pharmacy.addToShop");
  const tc = useTranslations("common");
  const tb = useTranslations("pharmacy.batches");
  const tr = useTranslations("pharmacy.catalog.rx");
  const tv = useTranslations("validation");
  const { storeId } = useProfile();
  const locale = usePreferences((s) => s.locale);
  const mode = useDataMode();
  const run = useCommand();
  const refusal = useRefusalText();
  const units = useUnits();
  const today = useShopToday();
  const ids = {
    name: useId(),
    strip: useId(),
    box: useId(),
    mrp: useId(),
    mrpFor: useId(),
    rx: useId(),
    shelf: useId(),
    cold: useId(),
    onShelf: useId(),
    qty: useId(),
    level: useId(),
    expiry: useId(),
    batch: useId(),
  };

  const draft = useMemo(() => medicineDraft(hit), [hit]);
  const splittable = hit.form?.splittable ?? draft.unit === "tab";
  const known = hit.item.packs?.[0];
  const [name, setName] = useState(draft.name);
  const [strip, setStrip] = useState(
    countText(known?.inner) || (splittable ? "10" : ""),
  );
  const [box, setBox] = useState(
    countText(known?.outer) || (splittable ? "10" : ""),
  );
  const [mrp, setMrp] = useState<number | null>(known?.mrp ?? null);
  const [mrpFor, setMrpFor] = useState<MrpFor>(splittable ? "strip" : "base");
  const [rx, setRx] = useState<RxClass>(draft.rxClass);
  const [cold, setCold] = useState(draft.coldChain);
  const [shelf, setShelf] = useState("");
  const [onShelf, setOnShelf] = useState(false);
  const [qtyText, setQtyText] = useState("");
  const [level, setLevel] = useState<MrpFor>(splittable ? "strip" : "base");
  const [expiryText, setExpiryText] = useState("");
  const [batchNo, setBatchNo] = useState("");
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [duplicateId, setDuplicateId] = useState<string | null>(null);

  // The shop's products of this catalog medicine (the duplicate rule, the pack suffix).
  const linked = useList("pharmacyProducts", { catalogId: hit.item.id });
  const linkedIds = useMemo(
    () =>
      (linked.items as unknown as PharmacyProduct[]).map((r) => r.productId),
    [linked.items],
  );
  const linkedProducts = useProductsOf(linkedIds);
  const existing = useMemo(
    () =>
      [...(linkedProducts?.values() ?? [])]
        .filter((p) => !p.deletedAt)
        .map((p) => ({
          productId: p.id,
          catalogId: hit.item.id as string | null,
          stripBase: stripBaseOf(p),
          replaced: !!p.replacedBy,
          product: p,
        })),
    [linkedProducts, hit.item.id],
  );

  const baseUnit = draft.unit as UnitCode;
  const packs = packsOf(splittable, countOf(strip), countOf(box));
  const levelFor = (l: MrpFor) => packs.find((p) => p.unit === l);
  // A level the pack no longer has falls back to the base unit (as the pickers show it).
  const has = (l: MrpFor) => l === "base" || !!levelFor(l);
  const mrpLevel: MrpFor = has(mrpFor) ? mrpFor : "base";
  const countLevel: MrpFor = has(level) ? level : "base";
  const mrpPer = mrpPerFor(mrpLevel, packs);
  const stripBase = stripBaseOf({ packs });
  const packIssue =
    packProblem(baseUnit, packs, units.decimals) ??
    (mrp !== null ? mrpProblem({ mrp, mrpPer, packs }) : null);
  const mrpMissing = mrp === null || mrp < 1;
  const mrpChoices: MrpFor[] = [
    "base",
    ...(levelFor("strip") ? (["strip"] as const) : []),
    ...(levelFor("box") ? (["box"] as const) : []),
  ];
  const levelName = (l: MrpFor) =>
    units.name(l === "base" ? baseUnit : (l as UnitCode));

  const parsedExpiry = onShelf
    ? expiryText.trim() === ""
      ? null
      : parseExpiry(expiryText, { kind: "expiry", today })
    : null;
  const expiryBad =
    onShelf && (parsedExpiry === null || typeof parsedExpiry !== "string");
  const qtyMilli = onShelf ? parseQty(qtyText) : null;
  const qtyBad = onShelf && !(qtyMilli !== null && qtyMilli > 0);
  const rxChoices = RX_CLASSES.filter(
    (c) => rxRank(c) >= rxRank(draft.rxClass),
  );
  const duplicateOf = (sb: number) =>
    findDuplicateMedicine(hit.item.id, sb, existing);
  const suffix = needsPackSuffix(hit.item.id, stripBase, existing);

  async function save() {
    setTried(true);
    if (saving || !name.trim() || packIssue || mrpMissing) return;
    if (onShelf && (expiryBad || qtyBad)) return;
    const dup = duplicateOf(stripBase);
    if (dup) {
      setDuplicateId(dup);
      return;
    }
    setSaving(true);
    const id = newId();
    const finalName = (
      suffix && !name.includes(packSuffix(stripBase))
        ? `${name.trim()} ${packSuffix(stripBase)}`
        : name.trim()
    ).slice(0, 120);
    const box = levelFor("box");
    const factor =
      countLevel === "base" ? 1 : (levelFor(countLevel)?.base ?? 1);
    const expiry = typeof parsedExpiry === "string" ? parsedExpiry : NO_EXPIRY;
    const batch = batchNo.trim().toUpperCase();
    const opening =
      onShelf && qtyMilli
        ? {
            unit: countLevel === "base" ? baseUnit : (countLevel as UnitCode),
            factor,
            qty: qtyMilli,
            batchId: batchIdFor(
              storeId,
              id,
              batchIdentity({ batchNo: batch, expiry }),
            ),
            batchNo: batch,
            expiry,
            mfgDate: null,
            ...(mrp ? { mrp, mrpPer } : {}),
            ...(box ? { boxBase: box.base } : {}),
          }
        : undefined;
    try {
      if (quick) {
        await run("medicine.quickAdd", {
          id,
          catalogId: hit.item.id,
          name: finalName,
          nameBn: "",
          unit: baseUnit,
          packs,
          mrp: mrp as number,
          mrpPer,
          aliases: draft.aliases,
          genericIds: draft.pharmacy.genericIds,
          companyId: draft.pharmacy.companyId,
          formId: draft.pharmacy.formId,
          rxClass: draft.rxClass,
          coldChain: draft.coldChain,
          ...(opening ? { opening } : {}),
        });
      } else {
        await run("medicine.create", {
          product: {
            id,
            name: finalName,
            nameBn: "",
            sku: "",
            barcode: "",
            categoryId: null,
            unit: baseUnit,
            purchasePrice: 0,
            sellingPrice:
              derivedSellingPrice({ mrp: mrp as number, mrpPer }) ?? 0,
            lowStockThreshold: 0,
            description: "",
            isActive: true,
            taxId: "",
            packs,
            mrp: mrp as number,
            mrpPer,
            aliases: draft.aliases,
            trackBatch: true,
          },
          pharmacy: {
            ...draft.pharmacy,
            overrides: rx !== draft.rxClass ? ["rxClass"] : [],
            ...(rx !== draft.rxClass ? { rxClass: rx } : {}),
            ...(cold !== draft.coldChain ? { coldChain: cold } : {}),
            ...(shelf.trim() ? { shelf: shelf.trim() } : {}),
          },
          ...(opening ? { opening } : {}),
        });
      }
      toast.success(t("saved", { name: finalName }));
      const product =
        (
          await loadProductsOf(
            [id],
            mode === "online" ? "online" : "offline",
          ).catch(() => null)
        )?.get(id) ??
        ({
          id,
          name: finalName,
          nameBn: "",
          unit: baseUnit,
          packs,
          mrp,
          mrpPer,
          sellingPrice: derivedSellingPrice({ mrp, mrpPer }) ?? 0,
          purchasePrice: 0,
          stock: opening ? opening.qty * opening.factor : 0,
          trackBatch: true,
          isActive: true,
        } as unknown as Product);
      onDone(product);
      onClose();
    } catch (error) {
      if (refusalCode(error) === "DUPLICATE_MEDICINE")
        setDuplicateId(duplicateOf(stripBase) ?? "");
      else toast.error(refusal(error));
    } finally {
      setSaving(false);
    }
  }

  const duplicate = duplicateId
    ? existing.find((e) => e.productId === duplicateId)?.product
    : undefined;

  return (
    <form
      className="flex flex-col gap-3"
      data-testid="add-to-shop"
      data-quick={quick || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-muted/50 p-2.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1">
          {catalogSubline(hit.item, hit.company?.name)}
          {hit.form ? ` · ${medFormName(hit.form, locale)}` : ""}
        </span>
        <CatalogStatusBadge status={hit.item.status} />
        <RxBadge rx={hit.item.rx} />
        {hit.item.coldChain ? (
          <Snowflake className="size-3.5 text-sky-600" aria-hidden />
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={ids.name} className="text-sm font-medium">
          {t("name")}
        </label>
        <Input
          id={ids.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          readOnly={quick}
          aria-invalid={tried && !name.trim()}
          data-testid="add-name"
        />
        {suffix ? (
          <p className="text-xs text-muted-foreground">
            {t("secondPack", { pack: packSuffix(stripBase) })}
          </p>
        ) : null}
      </div>

      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5 text-sm font-medium">{t("pack")}</legend>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{t("boxIs")}</span>
          <Input
            id={ids.box}
            aria-label={t("boxCount")}
            value={box}
            onChange={(e) => {
              setBox(e.target.value);
              setDuplicateId(null);
            }}
            inputMode="numeric"
            className="h-9 w-16 text-center"
            aria-invalid={tried && !!packIssue}
            data-testid="add-box"
          />
          {splittable ? (
            <>
              <span>{units.name("strip")} ×</span>
              <Input
                id={ids.strip}
                aria-label={t("stripCount")}
                value={strip}
                onChange={(e) => {
                  setStrip(e.target.value);
                  setDuplicateId(null);
                }}
                inputMode="numeric"
                className="h-9 w-16 text-center"
                aria-invalid={tried && !!packIssue}
                data-testid="add-strip"
              />
            </>
          ) : null}
          <span>{units.name(baseUnit)}</span>
        </div>
        {tried && packIssue ? (
          <p className="text-xs text-destructive" role="alert">
            {tv(packIssue as never)}
          </p>
        ) : null}
      </fieldset>

      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.mrp} className="text-sm font-medium">
            {t("mrp")}
          </label>
          <MoneyField
            id={ids.mrp}
            value={mrp}
            onValue={setMrp}
            aria-invalid={tried && mrpMissing}
            data-testid="add-mrp"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor={ids.mrpFor} className="text-sm font-medium">
            {t("mrpFor")}
          </label>
          <Select
            value={mrpLevel}
            onValueChange={(v) => setMrpFor(v as MrpFor)}
          >
            <SelectTrigger id={ids.mrpFor} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {mrpChoices.map((l) => (
                <SelectItem key={l} value={l}>
                  {t("perLevel", { unit: levelName(l) })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {tried && mrpMissing ? (
        <p className="-mt-1 text-xs text-destructive" role="alert">
          {t("mrpRequired")}
        </p>
      ) : null}

      {quick ? null : (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={ids.rx} className="text-sm font-medium">
              {t("rxClass")}
            </label>
            <Select value={rx} onValueChange={(v) => setRx(v as RxClass)}>
              <SelectTrigger
                id={ids.rx}
                className="w-full"
                data-testid="add-rx"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {rxChoices.map((c) => (
                  <SelectItem key={c} value={c}>
                    {tr(c)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">{t("rxHint")}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={ids.shelf} className="text-sm font-medium">
              {t("shelf")}
            </label>
            <Input
              id={ids.shelf}
              value={shelf}
              onChange={(e) => setShelf(e.target.value)}
              maxLength={40}
              data-testid="add-shelf"
            />
          </div>
          <label
            htmlFor={ids.cold}
            className="flex items-center gap-3 text-sm sm:col-span-2"
          >
            <Switch
              id={ids.cold}
              checked={cold}
              onCheckedChange={setCold}
              data-testid="add-cold"
            />
            <span>{t("coldChain")}</span>
          </label>
        </div>
      )}

      <div className="flex flex-col gap-2 rounded-lg border p-3">
        <label
          htmlFor={ids.onShelf}
          className="flex items-center gap-3 text-sm font-medium"
        >
          <Switch
            id={ids.onShelf}
            checked={onShelf}
            onCheckedChange={setOnShelf}
            data-testid="add-on-shelf"
          />
          <span>{t("onShelf")}</span>
        </label>
        {onShelf ? (
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={ids.qty} className="text-xs font-medium">
                {t("onShelfQty")}
              </label>
              <div className="flex gap-1.5">
                <Input
                  id={ids.qty}
                  value={qtyText}
                  onChange={(e) => setQtyText(e.target.value)}
                  inputMode="decimal"
                  className="w-20"
                  aria-invalid={tried && qtyBad}
                  data-testid="add-qty"
                />
                <Select
                  value={countLevel}
                  onValueChange={(v) => setLevel(v as MrpFor)}
                >
                  <SelectTrigger
                    className="min-w-0 flex-1"
                    aria-label={t("onShelfUnit")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {mrpChoices.map((l) => (
                      <SelectItem key={l} value={l}>
                        {levelName(l)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={ids.expiry} className="text-xs font-medium">
                {tb("expiryMmYy")}
              </label>
              <Input
                id={ids.expiry}
                value={expiryText}
                onChange={(e) => setExpiryText(e.target.value)}
                placeholder="07/27"
                inputMode="numeric"
                aria-invalid={tried && expiryBad}
                data-testid="add-expiry"
              />
            </div>
            <div className="col-span-2 flex flex-col gap-1.5">
              <label htmlFor={ids.batch} className="text-xs font-medium">
                {tb("batchNo")}
              </label>
              <Input
                id={ids.batch}
                value={batchNo}
                onChange={(e) => setBatchNo(e.target.value)}
                maxLength={40}
                autoCapitalize="characters"
                data-testid="add-batch"
              />
            </div>
            {tried && expiryBad ? (
              <p className="col-span-2 text-xs text-destructive" role="alert">
                {tb("expiryInvalid")}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {duplicateId !== null ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          role="alert"
          data-testid="add-duplicate"
        >
          <span className="min-w-0 flex-1">
            {t("duplicate", { name: duplicate?.name ?? name })}
          </span>
          {duplicate ? (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onDone(duplicate);
                onClose();
              }}
              data-testid="add-open-existing"
            >
              {t("useExisting")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-1 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button
          type="button"
          variant="outline"
          onClick={onClose}
          disabled={saving}
        >
          {tc("cancel")}
        </Button>
        <Button type="submit" disabled={saving} data-testid="add-save">
          {saving ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <PackagePlus aria-hidden />
          )}
          {quick ? t("quickSave") : t("save")}
        </Button>
      </div>
    </form>
  );
}
