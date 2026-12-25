import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createSerwistRoute } from "@serwist/turbopack";
import type { PharmacyFiles } from "../pharmacy-files";
import { pharmacySplit, readBuild, readLazyTargets } from "../pharmacy-split";

/**
 * Every page of the app, from the source folders (route groups dropped): these are what the
 * service worker saves so the app opens offline.
 *
 * They used to be found by looking for the built HTML files, but this route is itself prerendered
 * during `next build`, sometimes before those files were written, and then the list had no pages
 * at all: the app installed but did not open offline. The source folders are always complete.
 * The operator panel, the pharmacy's public marketing page and dynamic routes are left out (used
 * online only).
 */
function pageRoutes(): string[] {
  const root = join(process.cwd(), "src", "app");
  try {
    return readdirSync(root, { recursive: true })
      .map((file) => String(file).split(/[\\/]/))
      .filter((parts) => parts.at(-1) === "page.tsx")
      .map((parts) => parts.slice(0, -1))
      .filter(
        (dirs) =>
          !dirs.some(
            (d) =>
              d === "(admin)" ||
              d === "api" ||
              d === "pharmacy-info" ||
              d.startsWith("["),
          ),
      )
      .map((dirs) => `/${dirs.filter((d) => !/^\(.*\)$/.test(d)).join("/")}`);
  } catch {
    return []; // not at build time (the prerendered worker is served instead)
  }
}

// One revision per build: a new deployment refreshes every saved page once.
const revision = process.env.VERCEL_GIT_COMMIT_SHA ?? randomUUID();

/**
 * The built files only pharmacies use (src/app/serwist/pharmacy-split.ts), as paths under `.next`.
 * Only while building: Turbopack has written every script, style and manifest by the time this route
 * is prerendered. In development nothing is precached, so there is nothing to split.
 * Throws, and so fails the build, when the split is not safe to ship.
 */
function pharmacyOnlyFiles(): string[] {
  if (process.env.NEXT_PHASE !== "phase-production-build") return [];
  const root = process.cwd();
  const { core, pharmacy, unknown } = pharmacySplit(
    readBuild(join(/* turbopackIgnore: true */ root, ".next")),
    readLazyTargets(join(/* turbopackIgnore: true */ root, "src")),
  );
  if (pharmacy.length === 0)
    throw new Error(
      "The precache split found no pharmacy files: has Next changed how it writes its build? See src/app/serwist/pharmacy-split.ts.",
    );
  // Not wrong, only not split: grocery devices would save these too.
  if (unknown.length > 0)
    console.warn(
      `Precache split: not found in the build, so saved by every shop: ${unknown.join(", ")}`,
    );
  console.log(
    `Precache split: ${core.length} files for every shop, ${pharmacy.length} for pharmacies only.`,
  );
  return pharmacy;
}

const pages = pageRoutes();
const isPharmacyRoute = (page: string) => page.startsWith("/pharmacy/");
const pharmacyOnly = pharmacyOnlyFiles();
const pharmacyFiles: PharmacyFiles = {
  revision,
  pages: pharmacyOnly.length > 0 ? pages.filter(isPharmacyRoute) : [],
  files: pharmacyOnly.map((file) => `/_next/${file}`),
};

// Builds src/app/sw.ts into /serwist/sw.js (see src/app/sw.ts for what gets cached).
export const { dynamic, dynamicParams, revalidate, generateStaticParams, GET } =
  createSerwistRoute({
    swSrc: "src/app/sw.ts",
    globDirectory: ".next",
    globPatterns: ["static/**/*.{js,css,woff2,png,svg,ico}"],
    globIgnores: [
      "**/*.map",
      "static/chunks/**/*.hot-update.*",
      ...pharmacyOnly,
    ],
    // Files under .next/static are served from /_next/static
    modifyURLPrefix: { "static/": "/_next/static/" },
    // The pages, plus the brand logo and the app icons (so the installed app and its sidebar show
    // the right logo offline too, and a new logo reaches phones with the next deployment).
    additionalPrecacheEntries: [
      ...pages.filter((page) => !pharmacyFiles.pages.includes(page)),
      "/logo.png",
      "/pwa-icons/icon-192.png",
      "/pwa-icons/icon-512.png",
      "/pwa-icons/maskable-512.png",
    ].map((url) => ({ url, revision })),
    // What a pharmacy's page asks the worker to save as well (src/app/sw.ts).
    esbuildOptions: {
      define: { "self.__PHARMACY_FILES": JSON.stringify(pharmacyFiles) },
    },
    useNativeEsbuild: true,
  });
