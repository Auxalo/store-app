import {
  ArrowLeftRight,
  Banknote,
  Boxes,
  CalendarClock,
  ChartColumn,
  ClipboardList,
  ClipboardPen,
  CreditCard,
  LayoutDashboard,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Package,
  PackagePlus,
  PackageX,
  Receipt,
  RefreshCw,
  Settings,
  ShoppingCart,
  SlidersHorizontal,
  Tags,
  Truck,
  Undo2,
  Users,
  Wallet,
} from "lucide-react";

import type { Permission, Role } from "@/auth/permissions";
import { can } from "@/auth/permissions";
import type { BusinessType } from "@/lib/units";

export type NavKey =
  | "dashboard"
  | "pos"
  | "products"
  | "categories"
  | "inventory"
  | "expiry"
  | "catalogReview"
  | "sales"
  | "purchases"
  | "orders"
  | "shortList"
  | "returns"
  | "companyReturns"
  | "customers"
  | "suppliers"
  | "money"
  | "expenses"
  | "payments"
  | "reports"
  | "registers"
  | "sync"
  | "settings"
  | "customize"
  | "billing";

export type NavGroupKey =
  | "main"
  | "catalog"
  | "transactions"
  | "people"
  | "money"
  | "system";

export interface NavItem {
  key: NavKey;
  href: `/${string}`;
  icon: LucideIcon;
  group: NavGroupKey;
  /** Plan phase in which the real screen is built (drives the placeholder text). */
  phase: number;
  /** Shown in the phone bottom bar. */
  bottom?: boolean;
  /** Only for this kind of shop (a pharmacy's expiry screen). */
  only?: BusinessType;
}

export const navItems: readonly NavItem[] = [
  {
    key: "dashboard",
    href: "/dashboard",
    icon: LayoutDashboard,
    group: "main",
    phase: 7,
    bottom: true,
  },
  {
    key: "pos",
    href: "/pos",
    icon: ShoppingCart,
    group: "main",
    phase: 4,
    bottom: true,
  },
  {
    key: "products",
    href: "/products",
    icon: Package,
    group: "catalog",
    phase: 3,
    bottom: true,
  },
  {
    key: "categories",
    href: "/categories",
    icon: Tags,
    group: "catalog",
    phase: 3,
  },
  {
    key: "inventory",
    href: "/inventory",
    icon: Boxes,
    group: "catalog",
    phase: 3,
  },
  {
    key: "expiry",
    href: "/pharmacy/expiry",
    icon: CalendarClock,
    group: "catalog",
    phase: 10,
    only: "pharmacy",
  },
  {
    key: "catalogReview",
    href: "/pharmacy/review",
    icon: ListChecks,
    group: "catalog",
    phase: 10,
    only: "pharmacy",
  },
  {
    key: "sales",
    href: "/sales",
    icon: Receipt,
    group: "transactions",
    phase: 4,
    bottom: true,
  },
  {
    key: "purchases",
    href: "/purchases",
    icon: PackagePlus,
    group: "transactions",
    phase: 5,
  },
  {
    key: "orders",
    href: "/pharmacy/orders",
    icon: ListOrdered,
    group: "transactions",
    phase: 10,
    only: "pharmacy",
  },
  {
    key: "shortList",
    href: "/pharmacy/short-list",
    icon: ClipboardPen,
    group: "transactions",
    phase: 10,
    only: "pharmacy",
  },
  {
    key: "returns",
    href: "/returns",
    icon: Undo2,
    group: "transactions",
    phase: 5,
  },
  {
    key: "companyReturns",
    href: "/pharmacy/returns",
    icon: PackageX,
    group: "transactions",
    phase: 10,
    only: "pharmacy",
  },
  {
    key: "customers",
    href: "/customers",
    icon: Users,
    group: "people",
    phase: 5,
  },
  {
    key: "suppliers",
    href: "/suppliers",
    icon: Truck,
    group: "people",
    phase: 5,
  },
  {
    key: "money",
    href: "/money",
    icon: ArrowLeftRight,
    group: "money",
    phase: 7,
  },
  {
    key: "expenses",
    href: "/expenses",
    icon: Wallet,
    group: "money",
    phase: 5,
  },
  {
    key: "payments",
    href: "/payments",
    icon: Banknote,
    group: "money",
    phase: 5,
  },
  {
    key: "reports",
    href: "/reports",
    icon: ChartColumn,
    group: "money",
    phase: 7,
  },
  {
    key: "registers",
    href: "/pharmacy/registers",
    icon: ClipboardList,
    group: "money",
    phase: 10,
    only: "pharmacy",
  },
  { key: "sync", href: "/sync", icon: RefreshCw, group: "system", phase: 2 },
  {
    key: "settings",
    href: "/settings",
    icon: Settings,
    group: "system",
    phase: 6,
  },
  {
    key: "customize",
    href: "/customize",
    icon: SlidersHorizontal,
    group: "system",
    phase: 9,
  },
  // Shown only when the shop has billing (see app-sidebar.tsx).
  {
    key: "billing",
    href: "/billing",
    icon: CreditCard,
    group: "system",
    phase: 9,
  },
];

export const navGroups: readonly NavGroupKey[] = [
  "main",
  "catalog",
  "transactions",
  "people",
  "money",
  "system",
];

/** What a role needs to see each entry; entries not listed are open to everyone signed in. */
const NAV_PERMISSION: Partial<Record<NavKey, Permission>> = {
  dashboard: "dashboard.view",
  categories: "product.edit",
  expiry: "stock.adjust",
  catalogReview: "product.edit",
  purchases: "purchase.manage",
  // Today's order is a buyer's screen. The short list itself is open to cashiers (they add from the
  // counter, and the page lets them in), but kept out of their menu like the rest of purchasing.
  orders: "purchase.manage",
  shortList: "purchase.manage",
  returns: "sale.void",
  companyReturns: "purchase.manage",
  suppliers: "purchase.manage",
  money: "report.view",
  expenses: "expense.manage",
  reports: "report.view",
  registers: "report.view",
  settings: "settings.manage",
  customize: "product.edit",
  billing: "billing.manage",
};

/** A menu entry with the name it shows (a key in the "nav" namespace). */
export interface NavEntry extends NavItem {
  label: string;
}

/**
 * The name an entry shows (a key in the "nav" namespace): a pharmacy calls its products
 * "Medicines & products"; everything else keeps its own name.
 */
export function navLabel(
  key: NavKey,
  businessType: BusinessType = "retail",
): string {
  return businessType === "pharmacy" && key === "products"
    ? "productsPharmacy"
    : key;
}

/**
 * The menu for a role (and the kind of shop, which only changes names). Screens also check
 * permissions themselves; this just hides dead ends.
 */
export function navItemsFor(
  role: Role | undefined,
  businessType: BusinessType = "retail",
): NavEntry[] {
  return navItems
    .filter((item) => {
      if (item.only && item.only !== businessType) return false;
      const needed = NAV_PERMISSION[item.key];
      return !needed || can(role, needed);
    })
    .map((item) => ({ ...item, label: navLabel(item.key, businessType) }));
}

/** Where a role starts: the dashboard if it may see it, otherwise the counter. */
export function homeFor(role: Role | undefined): "/dashboard" | "/pos" {
  return can(role, "dashboard.view") ? "/dashboard" : "/pos";
}

export function findNavItem(pathname: string): NavItem | undefined {
  return navItems.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
}
