import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import manifest from "@/app/manifest";
import { isPharmacyHost, PHARMACY_BRAND } from "@/config/brand";
import nextConfig from "../../../next.config";
import { resetLinkFor, trustedOriginsFor } from "../app-origins";

const env = {
  BETTER_AUTH_URL: "https://hishab.trade",
  PHARMACY_APP_URL: "https://pharmacy.hishab.trade",
};
const request = (headers: Record<string, string>) =>
  new Request("http://10.0.0.3:3000/api/auth/sign-out", { headers });

describe("which addresses the sign-in server accepts", () => {
  it("the pharmacy address, a different one from the settings, and the request's own", () => {
    expect(trustedOriginsFor(undefined, {})).toEqual([
      "https://pharmacy.hishab.trade",
    ]);
    expect(
      trustedOriginsFor(
        request({ host: "preview.example.com", "x-forwarded-proto": "https" }),
        { PHARMACY_APP_URL: "https://pharmacy.example.com/" },
      ),
    ).toEqual([
      "https://pharmacy.hishab.trade",
      "https://pharmacy.example.com",
      "https://preview.example.com",
    ]);
  });

  it("never what another site claims to be", () => {
    const origins = trustedOriginsFor(
      request({ host: "hishab.trade", origin: "https://evil.example" }),
      env,
    );
    expect(origins).not.toContain("https://evil.example");
    expect(origins).toContain("http://hishab.trade");
  });

  it("a wrong setting is skipped", () => {
    expect(trustedOriginsFor(undefined, { PHARMACY_APP_URL: "" })).toHaveLength(
      1,
    );
    expect(
      trustedOriginsFor(undefined, { PHARMACY_APP_URL: "pharmacy" }),
    ).toHaveLength(1);
  });
});

describe("the new-password link", () => {
  const link =
    "https://hishab.trade/api/auth/reset-password/tok123?callbackURL=%2Freset-password";

  it("opens and comes back to the pharmacy address for a pharmacy", () => {
    const url = new URL(resetLinkFor(link, "pharmacy", env));
    expect(url.origin).toBe("https://pharmacy.hishab.trade");
    expect(url.pathname).toBe("/api/auth/reset-password/tok123");
    expect(url.searchParams.get("callbackURL")).toBe(
      "https://pharmacy.hishab.trade/reset-password",
    );
  });

  it("stays as it is for every other shop, and without a pharmacy address", () => {
    for (const type of ["retail", undefined, null])
      expect(resetLinkFor(link, type, env)).toBe(link);
    expect(
      resetLinkFor(link, "pharmacy", { ...env, PHARMACY_APP_URL: "" }),
    ).toBe(link);
    expect(
      resetLinkFor(link, "pharmacy", {
        ...env,
        PHARMACY_APP_URL: env.BETTER_AUTH_URL,
      }),
    ).toBe(link);
  });

  it("does not touch a page to come back to that is not a path of ours", () => {
    const odd = link.replace("%2Freset-password", "%2F%2Fevil.example");
    expect(
      new URL(resetLinkFor(odd, "pharmacy", env)).searchParams.get(
        "callbackURL",
      ),
    ).toBe("//evil.example");
  });
});

describe("the pharmacy address's web manifest", () => {
  const own = JSON.parse(
    readFileSync("public/manifest-pharmacy.webmanifest", "utf8"),
  ) as ReturnType<typeof manifest>;

  it("is the app's manifest with the pharmacy's name and colour", () => {
    const { name, short_name, description, theme_color, ...rest } = own;
    expect(name).toBe(`${PHARMACY_BRAND.name} | ${PHARMACY_BRAND.nameBn}`);
    expect(short_name).toBe(PHARMACY_BRAND.nameBn);
    expect(theme_color).toBe(PHARMACY_BRAND.themeColor);
    expect(description).toBeTruthy();
    expect(manifest()).toMatchObject(rest);
  });

  it("is chosen by the same rule as the brand, before the app's own file, and nothing else is", async () => {
    const rewrites = await nextConfig.rewrites?.();
    if (!rewrites || Array.isArray(rewrites)) throw new Error("no beforeFiles");
    expect(rewrites.afterFiles).toEqual([]);
    expect(rewrites.fallback).toEqual([]);
    expect(rewrites.beforeFiles).toHaveLength(1);
    const [rule] = rewrites.beforeFiles ?? [];
    expect(rule).toMatchObject({
      source: "/manifest.webmanifest",
      destination: "/manifest-pharmacy.webmanifest",
    });
    // (Next matches the whole host name, without its port.)
    const host = new RegExp(`^${rule.has?.[0].value}$`);
    for (const h of [
      "pharmacy.hishab.trade",
      "pharmacy.localhost",
      "hishab.trade",
      "xpharmacy.hishab.trade",
      "app.pharmacy.trade",
      "pharmacy",
    ])
      expect(host.test(h), h).toBe(isPharmacyHost(h));
  });
});
