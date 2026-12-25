// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://pharmacy.localhost/login" }
import { render, renderHook, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BrandDocument } from "@/components/layout/brand-document";
import { DEFAULT_BRAND, PHARMACY_BRAND } from "@/config/brand";
import bn from "@/i18n/messages/bn.json";
import en from "@/i18n/messages/en.json";
import { usePreferences } from "@/stores/preferences";
import { brandedTitle, useBrand, useBrandName } from "../use-brand";

describe("the brand on the pharmacy address", () => {
  it("is the pharmacy's in the browser, the default one in the page as built", () => {
    expect(renderHook(() => useBrand()).result.current).toBe(PHARMACY_BRAND);
    const Name = () => <>{useBrand().name}</>;
    expect(renderToString(<Name />)).toBe(DEFAULT_BRAND.name);
  });

  it("its name follows the app's language", () => {
    const { result, rerender } = renderHook(() => useBrandName());
    expect(result.current).toBe("ফার্মেসি হিসাব");
    usePreferences.getState().setLocale("en");
    rerender();
    expect(result.current).toBe("Trade Hishab Pharmacy");
  });

  it("the default brand's names are the ones every other address showed before", () => {
    expect(DEFAULT_BRAND.name).toBe(en.app.name);
    expect(DEFAULT_BRAND.nameBn).toBe(bn.app.name);
  });

  it("titles: only the app's name in them changes, once, and never on the default address", () => {
    expect(brandedTitle("Trade Hishab", PHARMACY_BRAND)).toBe(
      "Trade Hishab Pharmacy",
    );
    expect(brandedTitle("Sales · Trade Hishab", PHARMACY_BRAND)).toBe(
      "Sales · Trade Hishab Pharmacy",
    );
    expect(brandedTitle("Trade Hishab Pharmacy", PHARMACY_BRAND)).toBe(
      "Trade Hishab Pharmacy",
    );
    expect(brandedTitle("Trade Hishab", DEFAULT_BRAND)).toBe("Trade Hishab");
  });

  it("keeps the tab's title and the home screen name when Next writes them again", async () => {
    document.head.innerHTML =
      '<title>Trade Hishab</title><meta name="apple-mobile-web-app-title" content="Trade Hishab">';
    render(<BrandDocument />);
    const meta = () =>
      document.head.querySelector<HTMLMetaElement>("meta")?.content;
    expect(document.title).toBe("Trade Hishab Pharmacy");
    expect(meta()).toBe("Trade Hishab Pharmacy");
    document.title = "Trade Hishab";
    await waitFor(() => expect(document.title).toBe("Trade Hishab Pharmacy"));
  });
});
