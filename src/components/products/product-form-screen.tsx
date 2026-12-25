"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import * as z from "zod";
import { can } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { peekSku } from "@/commands/local/sku";
import { UnitDialog } from "@/components/customize/unit-dialog";
import { BackLink } from "@/components/shared/back-link";
import { ValidationError } from "@/components/shared/field-text";
import { lazyPart } from "@/components/shared/lazy-part";
import { useRefusalText } from "@/components/shared/refusal-text";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { errorCode, isOffline } from "@/data/errors";
import {
  useCategories,
  useCommand,
  useDuplicateCodeCheck,
  useList,
  useRecord,
} from "@/data/hooks";
import { useDataMode } from "@/data/mode-store";
import { getLocalDb } from "@/db/local/db";
import { getDeviceId } from "@/db/local/meta";
import type { Product } from "@/db/local/types";
import { useKnownBusinessType } from "@/hooks/use-business-type";
import { useTaxConfig } from "@/hooks/use-tax";
import { useUnits } from "@/hooks/use-units";
import { useFormat } from "@/i18n/use-format";
import { newId } from "@/lib/ids";
import { parseMoney } from "@/lib/money";
import { bnToEn } from "@/lib/numerals";
import {
  derivedSellingPrice,
  hasPharmacyFields,
  levelsOf,
  listPriceFor,
  type PackLevel,
  packProblem,
} from "@/lib/packs";
import { parseQty, roundToUnit } from "@/lib/qty";
import { NO_TAX, taxForProduct } from "@/lib/tax";
import type { BusinessType, Decimals } from "@/lib/units";
import { cn } from "@/lib/utils";
import { unitCodeSchema } from "@/schemas/unit";
import { usePreferences } from "@/stores/preferences";

// A pharmacy's form starts with a catalog search and has a medicine's own fields (class, cold
// chain, rack). Loaded only on a pharmacy: a grocery form never downloads them.
const CatalogFirst = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/medicine-form-fields").then(
        (m) => m.CatalogFirst,
      ),
    ),
  { ssr: false },
);
const MedicineFormFields = dynamic(
  () =>
    lazyPart(
      import("@/features/pharmacy/ui/medicine-form-fields").then(
        (m) => m.MedicineFormFields,
      ),
    ),
  { ssr: false },
);

/** What the medicine fields want saved (see src/features/pharmacy/ui/medicine-form-fields.tsx). */
interface MedicineEdit {
  changes: Record<string, unknown> | null;
  hasRecord: boolean;
}

const NONE = "none";
/** The product follows the shop's default tax (saved as ""; a select needs a non-empty value). */
const DEFAULT_TAX = "__default";
/** A choice at the end of the unit list that opens "add a unit" instead of picking one. */
const NEW_UNIT = "__new_unit__";
/** The pack levels the form builds (pharmacy): a strip of base units, and a box. */
const STRIP = "strip";
const BOX = "box";
/** What the printed MRP is for: one base unit, one strip or one box. */
type MrpFor = "base" | "strip" | "box";

/** A price must be entered and be more than zero. */
const priceText = z
  .string()
  .refine((v) => v.trim() !== "", { error: "required" })
  .refine((v) => v.trim() === "" || parseMoney(v) !== null, {
    error: "invalidNumber",
  })
  .refine((v) => (parseMoney(v) ?? 1) > 0, { error: "positive" });
const qtyText = z
  .string()
  .refine((v) => v.trim() === "" || parseQty(v) !== null, {
    error: "invalidNumber",
  });

/** A whole count typed in a pack-size box: "" = no such level. */
const countText = z
  .string()
  .refine((v) => v.trim() === "" || /^\d+$/.test(bnToEn(v.trim())), {
    error: "invalidNumber",
  });
const countOf = (v: string) =>
  v.trim() === "" ? 0 : Number.parseInt(bnToEn(v.trim()), 10) || 0;

/**
 * The pack levels the form's boxes describe (small to big): "1 strip = 10 tablets", "1 box = 10
 * strips" (= 100 tablets; without a strip the box size is in base units). Barcodes already on a
 * level are kept.
 */
function packsFromForm(
  v: { stripSize: string; boxSize: string },
  previous?: readonly PackLevel[],
): PackLevel[] {
  const strip = countOf(v.stripSize);
  const box = countOf(v.boxSize);
  const keep = (unit: string) =>
    previous?.find((l) => l.unit === unit)?.barcode
      ? { barcode: previous.find((l) => l.unit === unit)?.barcode }
      : {};
  const packs: PackLevel[] = [];
  if (strip > 0) packs.push({ unit: STRIP, base: strip, ...keep(STRIP) });
  if (box > 0)
    packs.push({
      unit: BOX,
      base: strip > 0 ? strip * box : box,
      ...keep(BOX),
    });
  return packs;
}

/** How many base units the MRP is printed for. */
function mrpPerOf(mrpFor: MrpFor, packs: readonly PackLevel[]): number {
  if (mrpFor === "base") return 1;
  return (
    packs.find((l) => l.unit === (mrpFor === "strip" ? STRIP : BOX))?.base ?? 1
  );
}

/** Only the name and the two prices are required; everything else is optional. */
const makeFormSchema = (
  showsCost: boolean,
  decimalsOf: (code: string) => Decimals,
) =>
  z
    .object({
      name: z.string().trim().min(1, { error: "required" }).max(120),
      sku: z.string().trim().max(60),
      barcode: z.string().trim().max(60),
      categoryId: z.string(),
      unit: unitCodeSchema,
      // People who cannot see the cost never fill it in, so it is not required of them.
      purchasePrice: showsCost ? priceText : z.string(),
      // Required unless an MRP is given (the selling price is then worked out from it).
      sellingPrice: z.string(),
      lowStockThreshold: qtyText,
      openingStock: qtyText,
      description: z.string().trim().max(500),
      isActive: z.boolean(),
      taxId: z.string(),
      // Pharmacy (shown for a pharmacy, or a product that already has packs).
      stripSize: countText,
      boxSize: countText,
      mrp: z
        .string()
        .refine((v) => v.trim() === "" || (parseMoney(v) ?? 0) > 0, {
          error: "invalidNumber",
        }),
      mrpFor: z.enum(["base", "strip", "box"]),
      aliases: z.string().trim().max(200),
      noDiscount: z.boolean(),
      trackBatch: z.boolean(),
    })
    .superRefine((v, ctx) => {
      if (v.mrp.trim() === "") {
        const issue = priceText.safeParse(v.sellingPrice);
        if (!issue.success)
          ctx.addIssue({
            code: "custom",
            path: ["sellingPrice"],
            message: issue.error.issues[0]?.message ?? "required",
          });
      }
      const packs = packsFromForm(v);
      const problem = packProblem(v.unit, packs, decimalsOf);
      if (problem)
        ctx.addIssue({
          code: "custom",
          path: [countOf(v.boxSize) > 0 ? "boxSize" : "stripSize"],
          message: problem,
        });
      // The MRP is for a level the product has.
      if (
        v.mrp.trim() !== "" &&
        v.mrpFor !== "base" &&
        !packs.some((l) => l.unit === (v.mrpFor === "strip" ? STRIP : BOX))
      )
        ctx.addIssue({ code: "custom", path: ["mrpFor"], message: "mrpPer" });
      const decimals = decimalsOf(v.unit);
      for (const field of ["lowStockThreshold", "openingStock"] as const) {
        const milli = v[field].trim() === "" ? 0 : parseQty(v[field]);
        if (milli !== null && roundToUnit(milli, decimals) !== milli) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "tooManyDecimals",
          });
        }
      }
    });
type FormValues = z.infer<ReturnType<typeof makeFormSchema>>;

const takaText = (poisha: number) =>
  poisha % 100 === 0 ? String(poisha / 100) : (poisha / 100).toFixed(2);
const qtyString = (milli: number) => String(milli / 1000);

export function ProductFormScreen() {
  const t = useTranslations();
  const { role } = useProfile();
  const id = useSearchParams().get("id");
  const editing = id !== null;

  const loaded = useRecord("products", id);
  const product = loaded.record as Product | undefined;
  // A new product's unit is picked once, when the form opens: wait for the shop's own setting
  // rather than a cached kind of shop that a switch may have left behind.
  const businessType = useKnownBusinessType();
  // Whether the product's stock has ever moved, from its record in either mode (online, the
  // device holds no movements): the same history the server's UNIT_LOCKED guard reads.
  const moved = (loaded.extra.stockMovements?.length ?? 0) > 0;

  if (!can(role, editing ? "product.edit" : "product.create")) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {t("products.noAccess")}
      </p>
    );
  }
  if ((editing && loaded.status === "loading") || !businessType)
    return <Skeleton className="mx-auto h-64 w-full max-w-2xl" />;
  if (editing && (!product || loaded.status !== "ready" || product.deletedAt)) {
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {t("products.notFound")}
      </p>
    );
  }
  return (
    <ProductForm
      key={id ?? "new"}
      product={product}
      businessType={businessType}
      moved={moved}
    />
  );
}

function ProductForm({
  product,
  businessType,
  moved,
}: {
  product?: Product;
  businessType: BusinessType;
  /** The product's stock has moved at least once (its base unit is then fixed). */
  moved: boolean;
}) {
  const t = useTranslations();
  const f = useFormat();
  const tax = useTaxConfig();
  const router = useRouter();
  const run = useCommand();
  const dataMode = useDataMode();
  const checkDuplicate = useDuplicateCodeCheck();
  const { role } = useProfile();
  const locale = usePreferences((s) => s.locale);
  const canSeeCost = can(role, "purchasePrice.view");

  const categories = useCategories()?.filter((c) => c.isActive);
  const units = useUnits();
  const refusal = useRefusalText();
  // The pack builder: a pharmacy's products, and any product that already has packs or an MRP (a
  // shop that is no longer a pharmacy can still see, change or clear them: with an MRP the selling
  // price is worked out from it, and a plain price box would be silently overruled).
  const pharmacy = businessType === "pharmacy";
  const packsShown = pharmacy || hasPharmacyFields(product);
  // A product sold in packs counts stock, movements and sales in its base unit: once something has
  // moved, it stays (the same rule as the server's UNIT_LOCKED guard).
  const unitLocked = !!product?.packs?.length && (product.stock !== 0 || moved);
  const [addingUnit, setAddingUnit] = useState(false);
  const [medicine, setMedicine] = useState<MedicineEdit | null>(null);
  // A medicine (a product with a pharmacy record) always keeps batches: its banned and recall rules
  // go by them, so the switch is locked on (the commands drop the change too).
  const phRecords = useList(
    "pharmacyProducts",
    { productId: product?.id },
    { pageSize: 1, enabled: pharmacy && product?.trackBatch === true },
  );
  const batchesLocked =
    pharmacy &&
    product?.trackBatch === true &&
    phRecords.items.some((r) => r.productId === product.id && !r.deletedAt);
  // A unit just added from this form is picked once it shows up in the list (selecting it a moment
  // earlier would be undone by the picker, which does not know it yet).
  const [pendingUnit, setPendingUnit] = useState<string | null>(null);

  const {
    register,
    control,
    handleSubmit,
    setError,
    setValue,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<FormValues>({
    resolver: zodResolver(makeFormSchema(canSeeCost, units.decimals)),
    defaultValues: {
      name: product?.name ?? "",
      sku: product?.sku ?? "",
      barcode: product?.barcode ?? "",
      categoryId: product?.categoryId ?? NONE,
      // A pharmacy counts its medicines in tablets unless told otherwise.
      unit: product?.unit ?? (pharmacy ? "tab" : "pcs"),
      purchasePrice: product ? takaText(product.purchasePrice) : "",
      sellingPrice: product ? takaText(product.sellingPrice) : "",
      lowStockThreshold: product ? qtyString(product.lowStockThreshold) : "",
      openingStock: "",
      description: product?.description ?? "",
      isActive: product?.isActive ?? true,
      taxId: product?.taxId || DEFAULT_TAX,
      ...packDefaults(product),
      // A pharmacy's new medicine keeps batches and expiry unless told otherwise.
      trackBatch: product ? product.trackBatch === true : pharmacy,
    },
  });
  const unit = watch("unit");
  const watchedCategory = watch("categoryId");
  // A pharmacy product kept in batches is a medicine: it has a pharmacy record too.
  const isMedicine = pharmacy && watch("trackBatch");
  useEffect(() => {
    if (pendingUnit && units.all.some((u) => u.code === pendingUnit)) {
      setValue("unit", pendingUnit, { shouldDirty: true });
      setPendingUnit(null);
    }
  }, [pendingUnit, units.all, setValue]);
  const cost = parseMoney(watch("purchasePrice")) ?? 0;
  // With an MRP, the selling price is worked out from it (per base unit).
  const formPacks = packsFromForm({
    stripSize: watch("stripSize"),
    boxSize: watch("boxSize"),
  });
  const mrpText = watch("mrp");
  const mrpFor = watch("mrpFor");
  const mrp = packsShown ? (parseMoney(mrpText) ?? 0) : 0;
  const mrpPer = mrpPerOf(mrpFor, formPacks);
  const derived = mrp > 0 ? derivedSellingPrice({ mrp, mrpPer }) : null;
  const price = derived ?? parseMoney(watch("sellingPrice")) ?? 0;
  const sellsAtLoss = canSeeCost && cost > 0 && price > 0 && price < cost;

  // A blank SKU is filled in automatically when the product is saved; show which one it will be.
  // (Not a live query: finding the device id may have to create it, which is a write.)
  const [nextSku, setNextSku] = useState<string>();
  useEffect(() => {
    // Online, the server hands out the number when the product is saved, so there is nothing to show.
    if (product || dataMode !== "offline") return;
    let cancelled = false;
    const db = getLocalDb();
    void getDeviceId(db)
      .then((deviceId) => peekSku(db, deviceId))
      .then((sku) => !cancelled && setNextSku(sku))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [product, dataMode]);

  const onSubmit = handleSubmit(async (v) => {
    // Online, the server refuses a used code in the save itself (below); asking first would be two
    // requests one after the other before the real one.
    for (const field of dataMode === "online"
      ? []
      : (["barcode", "sku"] as const)) {
      const clash = await checkDuplicate(field, v[field], product?.id);
      if (clash) {
        setError(field, {
          type: "duplicate",
          message: t(
            field === "barcode"
              ? "products.duplicateBarcode"
              : "products.duplicateSku",
            { name: clash.name },
          ),
        });
        return;
      }
    }

    // Pharmacy fields only from a form that shows them: a grocery product is saved as before.
    const packs = packsFromForm(v, product?.packs);
    const mrpValue = packsShown ? parseMoney(v.mrp) : null;
    const pharmacyFields = packsShown
      ? {
          packs,
          mrp: mrpValue && mrpValue > 0 ? mrpValue : null,
          mrpPer: mrpValue && mrpValue > 0 ? mrpPerOf(v.mrpFor, packs) : null,
          aliases: v.aliases,
          maxDiscountBp: v.noDiscount ? 0 : null,
        }
      : null;
    const sellingPrice =
      (pharmacyFields?.mrp
        ? derivedSellingPrice({
            mrp: pharmacyFields.mrp,
            mrpPer: pharmacyFields.mrpPer,
          })
        : null) ??
      parseMoney(v.sellingPrice) ??
      0;

    const next = {
      name: v.name,
      // One name, in whichever language the shop writes it. (An older separate Bangla name is
      // cleared on the next save, so the product is shown and found by this one name only.)
      nameBn: "",
      sku: v.sku,
      barcode: v.barcode,
      categoryId: v.categoryId === NONE ? null : v.categoryId,
      unit: v.unit,
      // Cashiers cannot see cost, so their form never carries (or changes) it.
      purchasePrice: canSeeCost
        ? (parseMoney(v.purchasePrice) ?? 0)
        : (product?.purchasePrice ?? 0),
      sellingPrice,
      lowStockThreshold: parseQty(v.lowStockThreshold) ?? 0,
      description: v.description,
      isActive: v.isActive,
      taxId: v.taxId === DEFAULT_TAX ? "" : v.taxId,
    };

    try {
      if (!product) {
        // Only what is set: a product without packs, MRP or limits stores none of them.
        const extra = pharmacyFields
          ? {
              ...(packs.length > 0 ? { packs } : {}),
              ...(pharmacyFields.mrp
                ? { mrp: pharmacyFields.mrp, mrpPer: pharmacyFields.mrpPer }
                : {}),
              ...(pharmacyFields.aliases
                ? { aliases: pharmacyFields.aliases }
                : {}),
              ...(v.noDiscount ? { maxDiscountBp: 0 } : {}),
              ...(v.trackBatch ? { trackBatch: true } : {}),
            }
          : {};
        const id = newId();
        const openingStock = parseQty(v.openingStock) ?? 0;
        // A medicine: the product and its pharmacy record ("তালিকায় নেই" until linked) in one
        // operation. Stock typed here has no batch, so it goes in as before and the record follows.
        const phFields = { catalogId: null, ...(medicine?.changes ?? {}) };
        if (pharmacy && v.trackBatch && openingStock === 0)
          await run("medicine.create", {
            product: { ...next, ...extra, id },
            pharmacy: { overrides: [], ...phFields },
          });
        else {
          await run("product.create", {
            ...next,
            ...extra,
            id,
            openingStock,
            openingMovementId: newId(),
          });
          if (pharmacy && v.trackBatch)
            await run("medicine.update", { id, pharmacy: phFields });
        }
        router.push("/products");
      } else {
        const changes = Object.fromEntries(
          (Object.keys(next) as Array<keyof typeof next>)
            // (An older product has no tax choice: that is the same as "default".)
            .filter(
              (k) =>
                next[k] !==
                (k === "taxId" ? (product.taxId ?? "") : product[k]),
            )
            .map((k) => [k, next[k]]),
        ) as Record<string, unknown>;
        if (pharmacyFields) {
          const was = {
            packs: product.packs ?? [],
            mrp: product.mrp ?? null,
            mrpPer: product.mrp ? (product.mrpPer ?? 1) : null,
            aliases: product.aliases ?? "",
            maxDiscountBp: product.maxDiscountBp ?? null,
          };
          // Packs and MRP go together, so the checks always see the whole of them.
          if (
            JSON.stringify(pharmacyFields.packs) !==
              JSON.stringify(was.packs) ||
            pharmacyFields.mrp !== was.mrp ||
            pharmacyFields.mrpPer !== was.mrpPer
          ) {
            changes.packs = pharmacyFields.packs;
            changes.mrp = pharmacyFields.mrp;
            changes.mrpPer = pharmacyFields.mrpPer;
            changes.unit = v.unit;
          }
          if (pharmacyFields.aliases !== was.aliases)
            changes.aliases = pharmacyFields.aliases;
          if (pharmacyFields.maxDiscountBp !== was.maxDiscountBp)
            changes.maxDiscountBp = pharmacyFields.maxDiscountBp;
          // Turning batches on keeps the stock there is as stock in no batch (the pool).
          if (v.trackBatch !== (product.trackBatch === true))
            changes.trackBatch = v.trackBatch;
          // The unit is only part of the edit when it changed (or the packs did, above).
          if (changes.unit === product.unit && !("packs" in changes))
            delete changes.unit;
        }
        // A medicine's own fields changed: one medicine.update carries both.
        const phChanges =
          pharmacy && v.trackBatch && medicine?.changes
            ? medicine.changes
            : null;
        if (phChanges)
          await run(
            "medicine.update",
            {
              id: product.id,
              ...(Object.keys(changes).length > 0 ? { changes } : {}),
              pharmacy: phChanges,
            },
            { baseVersion: product.version },
          );
        else if (Object.keys(changes).length > 0)
          await run(
            "product.update",
            { id: product.id, changes },
            { baseVersion: product.version },
          );
        router.push(`/products/view?id=${product.id}`);
      }
    } catch (error) {
      const code = errorCode(error);
      if (code === "DUPLICATE_SKU" || code === "DUPLICATE_BARCODE") {
        const field = code === "DUPLICATE_SKU" ? "sku" : "barcode";
        setError(field, {
          type: "duplicate",
          message: t(
            field === "sku"
              ? "products.duplicateSkuGeneric"
              : "products.duplicateBarcodeGeneric",
          ),
        });
        return;
      }
      // Refusals with their reason (the unit is locked, a pack size is wrong...).
      toast.error(
        isOffline(error) ? t("common.noInternetSaving") : refusal(error),
      );
    }
  });

  const unitLabel = units.name(unit);
  const text = (
    name: keyof FormValues,
    label: string,
    props: React.ComponentProps<typeof Input> = {},
    required = false,
  ) => (
    <Field data-invalid={!!errors[name]}>
      {/* The star is drawn by CSS, so the label's text (and its accessible name) is unchanged. */}
      <FieldLabel
        htmlFor={`f-${name}`}
        className={
          required
            ? "after:ms-0.5 after:text-destructive after:content-['*']"
            : undefined
        }
      >
        {label}
      </FieldLabel>
      <Input
        id={`f-${name}`}
        aria-invalid={!!errors[name]}
        {...register(name as never)}
        {...props}
      />
      <ValidationError error={errors[name] as never} />
    </Field>
  );

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      className="mx-auto flex w-full max-w-2xl flex-col gap-6"
    >
      <BackLink
        href={product ? `/products/view?id=${product.id}` : "/products"}
        label={t("nav.products")}
      />
      <h2 className="text-lg font-semibold">
        {product ? t("products.editTitle") : t("products.newTitle")}
      </h2>
      {pharmacy && !product ? (
        <CatalogFirst
          onCreated={(p) => router.push(`/products/view?id=${p.id}`)}
        />
      ) : null}
      <FieldGroup>
        {text(
          "name",
          t("products.name"),
          { autoFocus: !product, placeholder: t("products.namePlaceholder") },
          true,
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Controller
            control={control}
            name="categoryId"
            render={({ field }) => (
              <Field>
                <FieldLabel>{t("products.category")}</FieldLabel>
                <Select value={field.value} onValueChange={field.onChange}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>
                      {t("products.noCategory")}
                    </SelectItem>
                    {(categories ?? []).map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {locale === "bn" && c.nameBn ? c.nameBn : c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          />
          <Controller
            control={control}
            name="unit"
            render={({ field }) => (
              <Field>
                <FieldLabel>{t("products.unit")}</FieldLabel>
                <Select
                  value={field.value}
                  disabled={unitLocked}
                  onValueChange={(v) =>
                    v === NEW_UNIT
                      ? setAddingUnit(true)
                      : v && field.onChange(v)
                  }
                >
                  <SelectTrigger className="w-full" data-testid="unit-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(units.active.some((u) => u.code === field.value)
                      ? units.active
                      : [
                          ...units.active,
                          ...units.all.filter((u) => u.code === field.value),
                        ]
                    ).map((u) => (
                      <SelectItem key={u.code} value={u.code}>
                        {units.name(u.code)}
                      </SelectItem>
                    ))}
                    {can(role, "product.edit") ? (
                      <SelectItem value={NEW_UNIT} data-testid="unit-new">
                        {t("products.newUnit")}
                      </SelectItem>
                    ) : null}
                  </SelectContent>
                </Select>
                {unitLocked ? (
                  <FieldDescription data-testid="unit-locked">
                    {t("products.unitLocked")}
                  </FieldDescription>
                ) : null}
                <UnitDialog
                  unit={null}
                  open={addingUnit}
                  onOpenChange={setAddingUnit}
                  onSaved={setPendingUnit}
                />
              </Field>
            )}
          />
        </div>

        {packsShown ? (
          <PackBuilder
            register={register}
            control={control}
            errors={errors}
            unitName={unitLabel}
            levels={levelsOf({ unit, packs: formPacks })}
            mrp={mrp}
            mrpPer={mrpPer}
            sellingPrice={price}
          />
        ) : null}

        {/* The two prices side by side, also on a phone: they are short numbers. */}
        <div
          className={cn(
            "grid gap-3 sm:gap-4",
            canSeeCost ? "grid-cols-2" : "sm:grid-cols-2",
          )}
        >
          {canSeeCost
            ? text(
                "purchasePrice",
                // A medicine's cost is per base unit (one tablet), like its stock.
                packsShown
                  ? `${t("products.purchasePrice")} (${f.symbol} / ${unitLabel})`
                  : `${t("products.purchasePrice")} (${f.symbol})`,
                { inputMode: "decimal" },
                true,
              )
            : null}
          <div className="flex flex-col gap-1">
            {derived !== null ? (
              <Field>
                <FieldLabel>{`${t("products.sellingPrice")} (${f.symbol})`}</FieldLabel>
                <p
                  className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm"
                  data-testid="derived-price"
                >
                  {f.money(derived, "always")} / {unitLabel}
                </p>
                <FieldDescription>{t("products.fromMrp")}</FieldDescription>
              </Field>
            ) : (
              text(
                "sellingPrice",
                `${t("products.sellingPrice")} (${f.symbol})`,
                { inputMode: "decimal" },
                true,
              )
            )}
            {sellsAtLoss ? (
              <p
                className="text-xs text-amber-600 dark:text-amber-400"
                data-testid="below-cost"
              >
                {t("products.belowCost")}
              </p>
            ) : null}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field data-invalid={!!errors.sku}>
            <FieldLabel htmlFor="f-sku">{t("products.sku")}</FieldLabel>
            <Input
              id="f-sku"
              autoCapitalize="characters"
              placeholder={
                nextSku ? t("products.skuAuto", { sku: nextSku }) : undefined
              }
              aria-invalid={!!errors.sku}
              {...register("sku")}
            />
            <ValidationError error={errors.sku} />
            {!product ? (
              <FieldDescription>{t("products.skuHint")}</FieldDescription>
            ) : null}
          </Field>
          {text("barcode", t("products.barcode"), { inputMode: "numeric" })}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          {!product
            ? text(
                "openingStock",
                `${t("products.openingStock")} (${unitLabel})`,
                { inputMode: "decimal" },
              )
            : null}
          <Field data-invalid={!!errors.lowStockThreshold}>
            <FieldLabel htmlFor="f-lowStockThreshold">{`${t("products.lowStockThreshold")} (${unitLabel})`}</FieldLabel>
            <Input
              id="f-lowStockThreshold"
              inputMode="decimal"
              aria-invalid={!!errors.lowStockThreshold}
              {...register("lowStockThreshold")}
            />
            <ValidationError error={errors.lowStockThreshold} />
            <FieldDescription>{t("products.lowStockHint")}</FieldDescription>
          </Field>
        </div>

        {tax.enabled ? (
          <Controller
            control={control}
            name="taxId"
            render={({ field }) => {
              // What "Default" means for this product: its category's tax, else the shop default.
              const auto = taxForProduct(
                "",
                tax,
                watchedCategory === NONE ? null : watchedCategory,
              );
              const fallback =
                auto.taxRate > 0
                  ? { name: auto.taxName, rate: auto.taxRate }
                  : undefined;
              return (
                <Field>
                  <FieldLabel>{t("products.tax")}</FieldLabel>
                  <Select value={field.value} onValueChange={field.onChange}>
                    <SelectTrigger className="w-full" data-testid="product-tax">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT_TAX}>
                        {fallback
                          ? t("products.taxDefault", {
                              name: `${fallback.name} ${f.number(fallback.rate / 100)}%`,
                            })
                          : t("products.taxDefaultNone")}
                      </SelectItem>
                      {tax.rates
                        .filter((r) => r.active || r.id === field.value)
                        .map((r) => (
                          <SelectItem key={r.id} value={r.id}>
                            {r.name} {f.number(r.rate / 100)}%
                          </SelectItem>
                        ))}
                      <SelectItem value={NO_TAX}>
                        {t("products.noTax")}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              );
            }}
          />
        ) : null}

        {packsShown ? (
          <>
            {text("aliases", t("products.aliases"), {
              placeholder: t("products.aliasesPlaceholder"),
            })}
            <Controller
              control={control}
              name="noDiscount"
              render={({ field }) => (
                <Field orientation="horizontal">
                  <Switch
                    id="f-noDiscount"
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    data-testid="no-discount"
                  />
                  <FieldLabel htmlFor="f-noDiscount">
                    {t("products.noDiscount")}
                  </FieldLabel>
                </Field>
              )}
            />
            <Controller
              control={control}
              name="trackBatch"
              render={({ field }) => (
                <Field orientation="horizontal">
                  <Switch
                    id="f-trackBatch"
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    disabled={batchesLocked}
                    data-testid="track-batch"
                  />
                  <FieldLabel htmlFor="f-trackBatch">
                    {t("pharmacy.trackBatch")}
                    <span className="block text-xs font-normal text-muted-foreground">
                      {t("pharmacy.trackBatchHint")}
                    </span>
                  </FieldLabel>
                </Field>
              )}
            />
            {isMedicine ? (
              <MedicineFormFields
                productId={product?.id}
                onChange={setMedicine}
              />
            ) : null}
          </>
        ) : null}

        {text("description", t("products.description"))}

        {product ? (
          <Controller
            control={control}
            name="isActive"
            render={({ field }) => (
              <Field orientation="horizontal">
                <Switch
                  id="f-active"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
                <FieldLabel htmlFor="f-active">
                  {t("products.active")}
                </FieldLabel>
              </Field>
            )}
          />
        ) : null}

        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button type="button" variant="outline" onClick={() => router.back()}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" disabled={isSubmitting}>
            {t("common.save")}
          </Button>
        </div>
      </FieldGroup>
    </form>
  );
}

/** The pack and MRP boxes as the product has them (empty for a new product). */
function packDefaults(product?: Product) {
  const strip = product?.packs?.find((l) => l.unit === STRIP);
  const box = product?.packs?.find((l) => l.unit === BOX);
  const mrpPer = product?.mrpPer ?? 1;
  const mrpFor: MrpFor =
    box && mrpPer === box.base
      ? "box"
      : strip && mrpPer === strip.base
        ? "strip"
        : "base";
  return {
    stripSize: strip ? String(strip.base) : "",
    // With a strip, a box is counted in strips (1 box = 10 strips).
    boxSize: box ? String(strip ? box.base / strip.base : box.base) : "",
    mrp: product?.mrp ? takaText(product.mrp) : "",
    mrpFor,
    aliases: product?.aliases ?? "",
    noDiscount: product?.maxDiscountBp === 0,
    trackBatch: product?.trackBatch === true,
  };
}

/**
 * The pack builder (pharmacy): "1 strip = [10] tab", "1 box = [10] strip", the printed MRP and
 * what it is printed for, then the price of each level worked out from it (read only).
 */
function PackBuilder({
  register,
  control,
  errors,
  unitName,
  levels,
  mrp,
  mrpPer,
  sellingPrice,
}: {
  register: ReturnType<typeof useForm<FormValues>>["register"];
  control: ReturnType<typeof useForm<FormValues>>["control"];
  errors: ReturnType<typeof useForm<FormValues>>["formState"]["errors"];
  unitName: string;
  levels: Array<{ unit: string; base: number }>;
  mrp: number;
  mrpPer: number;
  sellingPrice: number;
}) {
  const t = useTranslations();
  const f = useFormat();
  const units = useUnits();
  const hasStrip = levels.some((l) => l.unit === STRIP);
  const anchor = { sellingPrice, mrp: mrp > 0 ? mrp : null, mrpPer };
  const sizeBox = (
    name: "stripSize" | "boxSize",
    label: string,
    per: string,
  ) => (
    <Field data-invalid={!!errors[name]}>
      <FieldLabel htmlFor={`f-${name}`}>{label}</FieldLabel>
      <div className="flex items-center gap-2 text-sm">
        <span className="shrink-0">
          {t("products.mrpForOne", {
            unit: units.name(name === "stripSize" ? STRIP : BOX),
          })}{" "}
          =
        </span>
        <Input
          id={`f-${name}`}
          inputMode="numeric"
          className="w-20"
          aria-invalid={!!errors[name]}
          data-testid={`f-${name}`}
          {...register(name)}
        />
        <span className="shrink-0">{per}</span>
      </div>
      <ValidationError error={errors[name]} />
    </Field>
  );

  return (
    <section
      className="flex flex-col gap-4 rounded-xl border p-3"
      data-testid="pack-builder"
    >
      <div>
        <h3 className="text-sm font-semibold">{t("products.packsTitle")}</h3>
        <p className="text-xs text-muted-foreground">
          {t("products.packsHint", { unit: unitName })}
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {sizeBox("stripSize", t("products.stripSize"), unitName)}
        {sizeBox(
          "boxSize",
          t("products.boxSize"),
          hasStrip ? units.name(STRIP) : unitName,
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={!!errors.mrp}>
          <FieldLabel htmlFor="f-mrp">{`${t("products.mrp")} (${f.symbol})`}</FieldLabel>
          <Input
            id="f-mrp"
            inputMode="decimal"
            aria-invalid={!!errors.mrp}
            data-testid="f-mrp"
            {...register("mrp")}
          />
          <ValidationError error={errors.mrp} />
        </Field>
        <Controller
          control={control}
          name="mrpFor"
          render={({ field }) => (
            <Field data-invalid={!!errors.mrpFor}>
              <FieldLabel>{t("products.mrpFor")}</FieldLabel>
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger className="w-full" data-testid="mrp-for">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="base">
                    {t("products.mrpForOne", { unit: unitName })}
                  </SelectItem>
                  {levels.some((l) => l.unit === STRIP) ? (
                    <SelectItem value="strip">
                      {t("products.mrpForOne", { unit: units.name(STRIP) })}
                    </SelectItem>
                  ) : null}
                  {levels.some((l) => l.unit === BOX) ? (
                    <SelectItem value="box">
                      {t("products.mrpForOne", { unit: units.name(BOX) })}
                    </SelectItem>
                  ) : null}
                </SelectContent>
              </Select>
              <ValidationError error={errors.mrpFor} />
            </Field>
          )}
        />
      </div>
      {sellingPrice > 0 ? (
        <ul
          className="flex flex-wrap gap-x-4 gap-y-1 text-sm"
          data-testid="level-prices"
        >
          {levels.map((level) => (
            <li key={level.unit}>
              <span className="text-muted-foreground">
                {t("products.mrpForOne", { unit: units.name(level.unit) })}
                {level.base > 1
                  ? ` (${f.integer(level.base)} ${unitName})`
                  : ""}
                :
              </span>{" "}
              <span className="font-medium">
                {f.money(listPriceFor(anchor, level.base), "always")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
