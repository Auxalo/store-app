"use client";

import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { can, type Permission } from "@/auth/permissions";
import { useProfile } from "@/auth/use-auth";
import { Skeleton } from "@/components/ui/skeleton";
import { useKnownBusinessType } from "@/hooks/use-business-type";

/**
 * The /pharmacy/** pages. The pages themselves are static (like every page under (app)); the
 * pharmacy screens load only once the device knows this shop is a pharmacy, so a grocery device
 * never downloads or runs them.
 */

const loading = () => <Skeleton className="h-40 w-full" />;

const ExpiryScreen = dynamic(
  () => import("./expiry-screen").then((m) => m.ExpiryScreen),
  { ssr: false, loading },
);
const PharmacyProfileScreen = dynamic(
  () => import("./profile-screen").then((m) => m.PharmacyProfileScreen),
  { ssr: false, loading },
);

const CatalogScreen = dynamic(
  () => import("./catalog-screen").then((m) => m.CatalogScreen),
  { ssr: false, loading },
);

const CatalogReviewScreen = dynamic(
  () => import("./catalog-review-screen").then((m) => m.CatalogReviewScreen),
  { ssr: false, loading },
);

const PharmacyPolicyScreen = dynamic(
  () => import("./policy-screen").then((m) => m.PharmacyPolicyScreen),
  { ssr: false, loading },
);

const RegistersScreen = dynamic(
  () => import("./registers-screen").then((m) => m.RegistersScreen),
  { ssr: false, loading },
);

const OrdersScreen = dynamic(
  () => import("./orders-screen").then((m) => m.OrdersScreen),
  { ssr: false, loading },
);

const ShortListScreen = dynamic(
  () => import("./short-list-screen").then((m) => m.ShortListScreen),
  { ssr: false, loading },
);

const CompanyReturnsScreen = dynamic(
  () => import("./company-returns-screen").then((m) => m.CompanyReturnsScreen),
  { ssr: false, loading },
);

const CompanyReturnBuilderScreen = dynamic(
  () =>
    import("./company-return-builder").then(
      (m) => m.CompanyReturnBuilderScreen,
    ),
  { ssr: false, loading },
);

const CompanyReturnViewScreen = dynamic(
  () => import("./company-return-view").then((m) => m.CompanyReturnViewScreen),
  { ssr: false, loading },
);

const CountScreen = dynamic(
  () => import("./count-screen").then((m) => m.CountScreen),
  { ssr: false, loading },
);

function PharmacyOnly({
  permission,
  children,
}: {
  permission: Permission;
  children: ReactNode;
}) {
  const t = useTranslations();
  const businessType = useKnownBusinessType();
  const { role } = useProfile();
  if (businessType === undefined) return loading();
  if (businessType !== "pharmacy")
    return (
      <p
        className="py-10 text-center text-sm text-muted-foreground"
        data-testid="not-pharmacy"
      >
        {t("pharmacy.notPharmacy")}
      </p>
    );
  if (!can(role, permission))
    return (
      <p className="py-10 text-center text-sm text-muted-foreground">
        {t("products.noAccess")}
      </p>
    );
  return children;
}

export function ExpiryPage() {
  return (
    <PharmacyOnly permission="stock.adjust">
      <ExpiryScreen />
    </PharmacyOnly>
  );
}

export function PharmacyProfilePage() {
  return (
    <PharmacyOnly permission="settings.manage">
      <PharmacyProfileScreen />
    </PharmacyOnly>
  );
}

export function CatalogPage() {
  return (
    <PharmacyOnly permission="product.edit">
      <CatalogScreen />
    </PharmacyOnly>
  );
}

/** Medicines not in the catalog or quick-added; linking or approving one is a product edit. */
export function CatalogReviewPage() {
  return (
    <PharmacyOnly permission="product.edit">
      <CatalogReviewScreen />
    </PharmacyOnly>
  );
}

export function PharmacyPolicyPage() {
  return (
    <PharmacyOnly permission="product.edit">
      <PharmacyPolicyScreen />
    </PharmacyOnly>
  );
}

/** The registers need report.view; the profit tab inside also needs profit.view. */
export function RegistersPage() {
  return (
    <PharmacyOnly permission="report.view">
      <RegistersScreen />
    </PharmacyOnly>
  );
}

/** Today's order needs purchase.manage (the same as its endpoint, /api/pharmacy/orders). */
export function OrdersPage() {
  return (
    <PharmacyOnly permission="purchase.manage">
      <OrdersScreen />
    </PharmacyOnly>
  );
}

/** The short list is open to every staff member who sells (shortList.* needs sale.create). */
export function ShortListPage() {
  return (
    <PharmacyOnly permission="sale.create">
      <ShortListScreen />
    </PharmacyOnly>
  );
}

/** Company returns (the list, a new one, one of them) need purchase.manage, like their commands. */
export function CompanyReturnsPage() {
  return (
    <PharmacyOnly permission="purchase.manage">
      <CompanyReturnsScreen />
    </PharmacyOnly>
  );
}

export function CompanyReturnNewPage() {
  return (
    <PharmacyOnly permission="purchase.manage">
      <CompanyReturnBuilderScreen />
    </PharmacyOnly>
  );
}

export function CompanyReturnViewPage() {
  return (
    <PharmacyOnly permission="purchase.manage">
      <CompanyReturnViewScreen />
    </PharmacyOnly>
  );
}

/** The batch-wise stock count (/inventory/count). */
export function CountPage() {
  return (
    <PharmacyOnly permission="stock.adjust">
      <CountScreen />
    </PharmacyOnly>
  );
}
