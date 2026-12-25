import {
  isOldPharmacyCache,
  isPharmacyCache,
  type PharmacySaveResult,
  pharmacyCacheName,
} from "@/lib/pharmacy-precache";

/**
 * Saving the pharmacy's screens on a pharmacy device (plan §3.6): what the service worker does when
 * a page asks for it (src/app/sw.ts). Apart from the worker so it can be tested.
 */

/** What the build found only pharmacies use (src/app/serwist/pharmacy-split.ts). */
export interface PharmacyFiles {
  /** One per build. */
  revision: string;
  /** "/pharmacy/expiry", ... */
  pages: string[];
  /** "/_next/static/chunks/x.js", ... (content-hashed: a name never changes its content). */
  files: string[];
}

export interface SaveDeps {
  caches: Pick<CacheStorage, "open" | "match">;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** The build files every device saves (the precache). */
  known: ReadonlySet<string>;
}

/** Downloads at once: a phone's connection is shared with the shop's sync. */
const AT_ONCE = 4;

async function eachOf(items: string[], run: (item: string) => Promise<void>) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let next = queue.shift(); next; next = queue.shift())
        await run(next);
    }),
  );
}

const BUILD_FILE = /\/_next\/static\/chunks\/[\w.~-]+\.(?:js|css)/g;

/**
 * Saves the files and pages that are missing from this build's pharmacy cache. The scripts first,
 * the pages after them, so a page that opens offline finds its scripts. Says how far it came
 * (offline, no room): what is saved stays, and the next request goes on from there. Never throws.
 */
export async function savePharmacyFiles(
  { revision, pages, files }: PharmacyFiles,
  { caches, fetch, known }: SaveDeps,
): Promise<PharmacySaveResult> {
  let scripts = false;
  try {
    if (pages.length + files.length === 0) return "all";
    const cache = await caches.open(pharmacyCacheName(revision));
    await eachOf(files, async (url) => {
      if (await cache.match(url)) return;
      // The version before may have the very same file: no need to download it again.
      const response = (await caches.match(url)) ?? (await fetch(url));
      if (!response.ok) throw new Error(`${response.status} ${url}`);
      await cache.put(url, response);
    });
    scripts = true;
    const mine = new Set(files);
    let complete = true;
    await eachOf(pages, async (url) => {
      if (await cache.match(url)) return;
      const response = await fetch(url, { cache: "reload" });
      if (!response.ok || response.redirected)
        throw new Error(`${response.status} ${url}`);
      // The server may already have a newer version than this worker, whose pages need scripts that
      // are not saved here. Such a page is left out: the new version's worker saves its own.
      const html = await response.clone().text();
      const fits = (html.match(BUILD_FILE) ?? []).every(
        (file) => mine.has(file) || known.has(file),
      );
      if (fits) await cache.put(url, response);
      else complete = false;
    });
    return complete ? "all" : "newer";
  } catch {
    return scripts ? "scripts" : "none";
  }
}

/**
 * While a new version installs: a device that keeps pharmacy screens (it has a pharmacy cache of
 * some build) gets this build's too, or the install fails, as it does when a file of the precache
 * cannot be saved. The old version then goes on serving, whole, and the browser tries again later.
 * A grocery device has no such cache: nothing is asked for.
 */
export async function installPharmacyFiles(
  caches: Pick<CacheStorage, "keys">,
  save: () => Promise<PharmacySaveResult>,
): Promise<void> {
  if (!(await caches.keys()).some(isPharmacyCache)) return;
  const saved = await save();
  if (saved !== "all")
    throw new Error(`The pharmacy screens were not saved (${saved})`);
}

/**
 * When this version takes over: the pharmacy caches of other builds go. First, whatever of this
 * build's files they have and its own cache does not is kept: the shop may have become a pharmacy
 * after this version was installed. Never throws, and keeps a cache whose files could not be copied.
 */
export async function dropOldPharmacyCaches(
  { revision, files }: PharmacyFiles,
  caches: Pick<CacheStorage, "open" | "keys" | "delete">,
): Promise<void> {
  try {
    const old = (await caches.keys()).filter((name) =>
      isOldPharmacyCache(name, revision),
    );
    if (old.length === 0) return;
    const mine = await caches.open(pharmacyCacheName(revision));
    for (const name of old) {
      const from = await caches.open(name);
      await eachOf(files, async (url) => {
        if (await mine.match(url)) return;
        const response = await from.match(url);
        if (response) await mine.put(url, response);
      });
      await caches.delete(name);
    }
  } catch {
    // No room, say: tried again when the next version takes over.
  }
}
