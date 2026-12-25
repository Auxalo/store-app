"use client";

import { useEffect } from "react";
import { brandedTitle, useBrand } from "@/hooks/use-brand";

/** Tags that name the app when it is put on a home screen. */
const NAMES =
  'meta[name="apple-mobile-web-app-title"], meta[name="application-name"]';

/**
 * The brand in the page's <head> (the tab's title, the home screen name), on the pharmacy address.
 * The static pages carry the default name there, and Next writes it again on navigation, so the
 * head is watched. On every other address this does nothing.
 */
export function BrandDocument() {
  const brand = useBrand();
  useEffect(() => {
    if (brand.key === "default") return;
    const apply = () => {
      const title = brandedTitle(document.title, brand);
      if (title !== document.title) document.title = title;
      for (const tag of document.head.querySelectorAll<HTMLMetaElement>(NAMES))
        if (tag.content !== brand.name) tag.content = brand.name;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [brand]);
  return null;
}
