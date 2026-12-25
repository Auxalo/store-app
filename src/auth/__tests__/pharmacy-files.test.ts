import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPrecachePharmacyMessage } from "@/lib/pharmacy-precache";
import {
  ASK_AGAIN_MS,
  pharmacyFilesSaved,
  resetPharmacyFilesForTests,
  SAVE_WAIT_MS,
  savePharmacyFiles,
} from "../pharmacy-files";

/**
 * Asking the service worker to save the pharmacy screens (plan §3.6, Phase 5): the running worker
 * once, a new one as soon as it is installed, and whichever takes over.
 */

class Worker extends EventTarget {
  asked = 0;
  /** What it says about saving them; null: nothing (it was stopped, say). */
  answer: string | null = "all";
  constructor(public state: string) {
    super();
  }
  postMessage(message: unknown, [port]: MessagePort[] = []) {
    if (!isPrecachePharmacyMessage(message)) return;
    this.asked++;
    if (this.answer) port?.postMessage(this.answer);
  }
  become(state: string) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}
class Registration extends EventTarget {
  active: Worker | null = null;
  waiting: Worker | null = null;
  installing: Worker | null = null;
}
class Container extends EventTarget {
  controller: Worker | null = null;
  constructor(readonly ready: Promise<Registration>) {
    super();
  }
  getRegistration = async (): Promise<Registration | undefined> => registration;
}

let registration: Registration;
let container: Container;
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  resetPharmacyFilesForTests();
  registration = new Registration();
  registration.active = new Worker("activated");
  container = new Container(Promise.resolve(registration));
  container.controller = registration.active;
  vi.stubGlobal("navigator", { serviceWorker: container });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("saving the pharmacy screens for offline use", () => {
  it("asks the running worker once, however often it is called", async () => {
    savePharmacyFiles();
    savePharmacyFiles();
    await settled();
    savePharmacyFiles();
    expect(registration.active?.asked).toBe(1);
  });

  it("asks again after a while, in case the signal was lost while it was saving", async () => {
    savePharmacyFiles();
    await settled();
    vi.useFakeTimers({ now: Date.now() + ASK_AGAIN_MS + 1 });
    savePharmacyFiles();
    expect(registration.active?.asked).toBe(2);
  });

  it("asks a new version when it is installed, before it takes over", async () => {
    savePharmacyFiles();
    await settled();
    const next = new Worker("installing");
    registration.installing = next;
    registration.dispatchEvent(new Event("updatefound"));
    expect(next.asked).toBe(0);
    next.become("installed");
    expect(next.asked).toBe(1);
    // Taking over does not ask it twice.
    next.state = "activated";
    container.controller = next;
    container.dispatchEvent(new Event("controllerchange"));
    expect(next.asked).toBe(1);
  });

  it("asks one already waiting, and one that took over unseen; never one that failed", async () => {
    const waiting = new Worker("installed");
    registration.waiting = waiting;
    const failed = new Worker("installing");
    registration.installing = failed;
    savePharmacyFiles();
    await settled();
    expect(waiting.asked).toBe(1);
    failed.become("redundant");
    expect(failed.asked).toBe(0);
    const other = new Worker("activated");
    container.controller = other;
    container.dispatchEvent(new Event("controllerchange"));
    expect(other.asked).toBe(1);
  });

  it("asks the waiting version again too: it is the one the next start opens", async () => {
    savePharmacyFiles();
    await settled();
    const next = new Worker("installing");
    next.answer = null;
    registration.installing = next;
    registration.dispatchEvent(new Event("updatefound"));
    next.become("installed");
    registration.installing = null;
    registration.waiting = next;
    savePharmacyFiles();
    expect(next.asked).toBe(1);
    vi.useFakeTimers({ now: Date.now() + ASK_AGAIN_MS + 1 });
    savePharmacyFiles();
    expect(next.asked).toBe(2);
  });

  it("asks one that could not save them at the next call, not half an hour later", async () => {
    const waiting = new Worker("installed");
    waiting.answer = "none";
    registration.waiting = waiting;
    savePharmacyFiles();
    await settled();
    expect(waiting.asked).toBe(1);
    waiting.answer = "all";
    savePharmacyFiles();
    await settled();
    savePharmacyFiles();
    expect(waiting.asked).toBe(2);
    expect(registration.active?.asked).toBe(1);
  });

  it("does nothing without a service worker", () => {
    vi.stubGlobal("navigator", {});
    expect(() => savePharmacyFiles()).not.toThrow();
  });
});

describe("before a shop becomes a pharmacy on this device", () => {
  const active = () => registration.active as Worker;

  it("waits for the worker to have saved the screens", async () => {
    expect(await pharmacyFilesSaved()).toBe(true);
    expect(active().asked).toBe(1);
    // A page of a newer version is no reason to refuse: every script is there.
    for (const answer of ["newer", "scripts"]) {
      active().answer = answer;
      expect(await pharmacyFilesSaved()).toBe(true);
    }
  });

  it("no, when a script could not be saved, or it never answers", async () => {
    active().answer = "none";
    expect(await pharmacyFilesSaved()).toBe(false);
    active().answer = null;
    vi.useFakeTimers();
    const waiting = pharmacyFilesSaved();
    await vi.advanceTimersByTimeAsync(SAVE_WAIT_MS + 1);
    expect(await waiting).toBe(false);
  });

  it("without a service worker the app needs the internet anyway: whether there is any", async () => {
    container.getRegistration = async () => undefined;
    expect(await pharmacyFilesSaved()).toBe(true);
    vi.stubGlobal("navigator", { onLine: false });
    expect(await pharmacyFilesSaved()).toBe(false);
  });
});
