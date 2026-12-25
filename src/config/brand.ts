import { type BusinessType, businessTypeOf } from "@/lib/business-type";

/**
 * The app's name and look, by the address it is opened on (plan §3.4). The pharmacy address
 * ("pharmacy.hishab.trade") shows the pharmacy brand; every other address the default one. Pages are
 * static, so a page asks for this in the browser (`window.location.hostname`), with the default
 * brand as what the server rendered. It changes names and colours only: what a shop can do depends
 * on its own `store.businessType`, never on the address.
 */
export interface Brand {
  key: "default" | "pharmacy";
  name: string;
  nameBn: string;
  /** Path of the logo, on this origin. */
  logo: string;
  themeColor: string;
}

export const DEFAULT_BRAND: Brand = {
  key: "default",
  name: "Trade Hishab",
  nameBn: "ট্রেড হিসাব",
  logo: "/logo.png",
  themeColor: "#15803d",
};

export const PHARMACY_BRAND: Brand = {
  key: "pharmacy",
  name: "Trade Hishab Pharmacy",
  nameBn: "ফার্মেসি হিসাব",
  logo: "/logo.png",
  themeColor: "#0f766e",
};

/** The pharmacy app's public address (also trusted by the sign-in server). */
export const PHARMACY_ORIGIN = "https://pharmacy.hishab.trade";

/**
 * Whether an address is the pharmacy one: its first label is "pharmacy". Takes a hostname or a
 * `Host` header (a port is fine). The same rule as the manifest rewrite's `pharmacy\\..*`
 * (next.config.ts).
 */
export const isPharmacyHost = (host: string | null | undefined): boolean =>
  /^pharmacy\../i.test((host ?? "").trim());

/** The brand of an address. The same object every time, so it can be a store snapshot. */
export const brandFor = (host: string | null | undefined): Brand =>
  isPharmacyHost(host) ? PHARMACY_BRAND : DEFAULT_BRAND;

/** The kind of shop an address suggests (the sign-up form's preselected card). */
export const businessTypeForHost = (
  host: string | null | undefined,
): BusinessType => (isPharmacyHost(host) ? "pharmacy" : "retail");

/** The kind of shop a sign-up makes: what was chosen, else what the `Host` header suggests. */
export const signupBusinessType = (
  chosen: BusinessType | null | undefined,
  host: string | null | undefined,
): BusinessType => chosen ?? businessTypeForHost(host);

/**
 * The address links in a shop's mails open (no trailing slash; "" when none is set): the pharmacy
 * address for a pharmacy when there is one, else the app's own.
 */
export function appUrlFor(
  businessType: unknown,
  env: { BETTER_AUTH_URL?: string; PHARMACY_APP_URL?: string },
): string {
  const own = env.BETTER_AUTH_URL || "";
  const url =
    businessTypeOf(businessType) === "pharmacy"
      ? env.PHARMACY_APP_URL || own
      : own;
  return url.replace(/\/+$/, "");
}
