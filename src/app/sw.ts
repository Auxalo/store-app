/// <reference lib="webworker" />
import {
  CacheFirst,
  ExpirationPlugin,
  NetworkOnly,
  type PrecacheEntry,
  Serwist,
  type SerwistGlobalConfig,
  type SerwistPlugin,
  StaleWhileRevalidate,
} from "serwist";
import {
  isPrecachePharmacyMessage,
  type PharmacySaveResult,
  pharmacyCacheName,
} from "@/lib/pharmacy-precache";
import {
  dropOldPharmacyCaches,
  installPharmacyFiles,
  type PharmacyFiles,
  savePharmacyFiles,
} from "./serwist/pharmacy-files";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
    /** Written in by the build (src/app/serwist/[path]/route.ts). */
    __PHARMACY_FILES: PharmacyFiles;
  }
}

declare const self: ServiceWorkerGlobalScope;

const manifest = self.__SW_MANIFEST ?? [];

/**
 * The pharmacy's own screens (plan §3.6). They are not in the precache, so a grocery device never
 * downloads them; a pharmacy's page asks for them (src/auth/pharmacy-files.ts), and they are kept
 * in a cache of this build's own, `pharmacy-<revision>`.
 */
const pharmacy = self.__PHARMACY_FILES;
const pharmacyScripts = new Set(pharmacy.files);
const pharmacyCache = pharmacyCacheName(pharmacy.revision);
/** Opening a pharmacy file online never starts the cache: only a pharmacy's page does. */
const readOnly: SerwistPlugin = { cacheWillUpdate: async () => null };
const savedPharmacyFile = () =>
  new CacheFirst({
    cacheName: pharmacyCache,
    // Detail pages are one page that reads "?id=…", as in the precache.
    matchOptions: { ignoreSearch: true, ignoreVary: true },
    plugins: [readOnly],
  });

let saving: Promise<PharmacySaveResult> | null = null;
/** Saves what is missing (one run at a time; asking again after a failure tries again). */
function savePharmacy(): Promise<PharmacySaveResult> {
  saving ??= savePharmacyFiles(pharmacy, {
    caches,
    fetch: (url, init) => fetch(url, init),
    known: new Set(manifest.map((e) => (typeof e === "string" ? e : e.url))),
  }).finally(() => {
    saving = null;
  });
  return saving;
}

self.addEventListener("message", (event) => {
  if (!isPrecachePharmacyMessage(event.data)) return;
  const [port] = event.ports;
  event.waitUntil(savePharmacy().then((saved) => port?.postMessage(saved)));
});
self.addEventListener("install", (event) => {
  event.waitUntil(installPharmacyFiles(caches, savePharmacy));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(dropOldPharmacyCaches(pharmacy, caches));
});

/**
 * The service worker caches the app itself (HTML shell, JS, CSS, fonts, icons), never business
 * data. Store data lives in IndexedDB; /api/* always goes to the network.
 */
const serwist = new Serwist({
  precacheEntries: manifest,
  // Detail pages are one static page that reads "?id=…" in the browser (so any product, even one
  // created offline, opens from the precache). Match precached pages whatever the query string.
  precacheOptions: { ignoreURLParametersMatching: [/.*/] },
  // Only an explicit "Update" tap activates a waiting worker, so a sale is never interrupted.
  skipWaiting: false,
  clientsClaim: true,
  navigationPreload: false,
  runtimeCaching: [
    // Business and auth APIs: never cached.
    {
      matcher: ({ url }) => url.pathname.startsWith("/api/"),
      handler: new NetworkOnly(),
    },
    // The pharmacy's scripts and pages, from their own cache when this device has them.
    {
      matcher: ({ url, sameOrigin }) =>
        sameOrigin && pharmacyScripts.has(url.pathname),
      handler: savedPharmacyFile(),
    },
    {
      matcher: ({ request, url, sameOrigin }) =>
        sameOrigin &&
        request.mode === "navigate" &&
        url.pathname.startsWith("/pharmacy/"),
      handler: savedPharmacyFile(),
    },
    // Next static assets are content-hashed, so they can be cached forever.
    {
      matcher: ({ url }) => url.pathname.startsWith("/_next/static/"),
      handler: new CacheFirst({
        cacheName: "next-static",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 300,
            maxAgeSeconds: 60 * 60 * 24 * 365,
          }),
        ],
      }),
    },
    // Icons and other public images.
    {
      matcher: ({ request }) => request.destination === "image",
      handler: new StaleWhileRevalidate({
        cacheName: "images",
        plugins: [
          new ExpirationPlugin({
            maxEntries: 100,
            maxAgeSeconds: 60 * 60 * 24 * 30,
          }),
        ],
      }),
    },
    // Page navigations and the RSC payloads next/link requests: prefer fresh, fall back offline.
    {
      matcher: ({ request, sameOrigin }) =>
        sameOrigin &&
        (request.mode === "navigate" || request.headers.get("RSC") === "1"),
      handler: new StaleWhileRevalidate({
        cacheName: "pages",
        plugins: [new ExpirationPlugin({ maxEntries: 120 })],
      }),
    },
  ],
  fallbacks: {
    entries: [
      {
        // Any uncached document navigation falls back to the precached app entry.
        url: "/",
        matcher: ({ request }) => request.destination === "document",
      },
    ],
  },
});

serwist.addEventListeners();
