import {
  isPharmacySaveResult,
  type PharmacySaveResult,
  PRECACHE_PHARMACY_MESSAGE,
} from "@/lib/pharmacy-precache";

/**
 * Asks the service worker to save the pharmacy screens for offline use (plan §3.6, Phase 5). They
 * are not part of what every device saves, so a grocery shop never downloads them; a pharmacy's
 * page asks for them:
 *   - before the shop becomes one here (src/components/customize/business-type-screen.tsx), which
 *     waits for the answer;
 *   - after login (src/auth/use-auth.tsx), and on every later start of the app;
 *   - when a sync says the shop is a pharmacy (src/sync/manager.ts);
 *   - when an app update arrives: the new worker saves them while it installs if this device has
 *     them already (src/app/sw.ts); it is also asked as soon as it is installed, while the old one
 *     still serves, and again when it takes over.
 * Asking twice is harmless: the worker skips what it has saved already. A worker that says it could
 * not save them is asked again at the next call (a sync calls this every few minutes); one that has
 * them, or did not answer, only now and then. Without a service worker (development, an old browser)
 * nothing happens.
 */

/** A worker already asked is asked again only after this long (unless it said it failed). */
export const ASK_AGAIN_MS = 30 * 60_000;
/** Longest wait for an answer before a shop becomes a pharmacy (about 1 MB on a slow line). */
export const SAVE_WAIT_MS = 2 * 60_000;

/** When each worker was last asked from this page. */
let asked = new WeakMap<ServiceWorker, number>();
let registration: ServiceWorkerRegistration | null = null;
let watching = false;

/** Asks a worker, and resolves with its answer (never, when it does not give one). */
function send(worker: ServiceWorker): Promise<PharmacySaveResult> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (event) => {
      port1.close();
      if (isPharmacySaveResult(event.data)) resolve(event.data);
    };
    worker.postMessage(PRECACHE_PHARMACY_MESSAGE, [port2]);
  });
}

function ask(worker: ServiceWorker | null | undefined) {
  if (!worker || worker.state === "redundant") return;
  const last = asked.get(worker);
  if (last !== undefined && Date.now() - last < ASK_AGAIN_MS) return;
  asked.set(worker, Date.now());
  void send(worker).then((saved) => {
    if (saved === "none" || saved === "scripts") asked.delete(worker);
  });
}

/** Asks a worker once it is installed (one still installing would only do it later anyway). */
function askWhenInstalled(worker: ServiceWorker | null) {
  if (!worker) return;
  if (worker.state !== "installing") {
    ask(worker);
    return;
  }
  worker.addEventListener("statechange", () => {
    if (worker.state !== "installing") ask(worker);
  });
}

const workers = () =>
  (globalThis as { navigator?: Navigator }).navigator?.serviceWorker;

/** Only for a pharmacy shop. Never throws, never waits. */
export function savePharmacyFiles(): void {
  const container = workers();
  if (!container) return;
  if (watching) {
    ask(container.controller);
    // The one waiting is the one that matters after the next start of the app.
    ask(registration?.active);
    ask(registration?.waiting);
    return;
  }
  watching = true;
  container.addEventListener("controllerchange", () =>
    ask(container.controller),
  );
  void container.ready
    .then((ready) => {
      registration = ready;
      ask(ready.active);
      ask(ready.waiting);
      askWhenInstalled(ready.installing);
      ready.addEventListener("updatefound", () =>
        askWhenInstalled(ready.installing),
      );
    })
    .catch(() => undefined);
}

/**
 * Before the shop becomes a pharmacy on this device: saves the pharmacy's screens and waits for
 * them. The counter shows pharmacy parts the moment the shop is one, so without them it could not
 * sell offline. False when they could not be saved. Without a service worker the app only works
 * online anyway: then it is whether there is a connection.
 */
export async function pharmacyFilesSaved(): Promise<boolean> {
  const online = globalThis.navigator?.onLine !== false;
  const container = workers();
  const found = await container?.getRegistration().catch(() => undefined);
  if (!container || !found) return online;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"none">((resolve) => {
    timer = setTimeout(() => resolve("none"), SAVE_WAIT_MS);
  });
  // (The first visit: the worker may still be installing.)
  const answer = container.ready.then(({ active }) =>
    active ? send(active) : ("none" as const),
  );
  try {
    return (await Promise.race([answer, late])) !== "none";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** For tests: as if the page had just been opened. */
export function resetPharmacyFilesForTests() {
  asked = new WeakMap();
  registration = null;
  watching = false;
}
