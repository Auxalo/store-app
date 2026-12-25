import { describe, expect, it } from "vitest";
import {
  dropOldPharmacyCaches,
  installPharmacyFiles,
  type PharmacyFiles,
  savePharmacyFiles,
} from "../pharmacy-files";

/** The browser's caches, as far as saving uses them. */
function fakeCaches() {
  const stores = new Map<string, Map<string, Response>>();
  const open = async (name: string) => {
    const store = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, store);
    return {
      match: async (url: string) => store.get(url)?.clone(),
      put: async (url: string, response: Response) => {
        store.set(url, response);
      },
    } as unknown as Cache;
  };
  return {
    stores,
    caches: {
      open,
      match: async (url: string) => {
        for (const store of stores.values())
          if (store.has(url)) return store.get(url)?.clone();
        return undefined;
      },
      keys: async () => [...stores.keys()],
      delete: async (name: string) => stores.delete(name),
    } as unknown as Pick<CacheStorage, "open" | "match" | "keys" | "delete">,
  };
}

const chunk = (name: string) => `/_next/static/chunks/${name}`;
const build: PharmacyFiles = {
  revision: "b2",
  pages: ["/pharmacy/expiry", "/pharmacy/orders"],
  files: [chunk("expiry.js"), chunk("orders.js"), chunk("same.js")],
};
const known = new Set([chunk("main.js")]);
const page = (...scripts: string[]) =>
  `<html>${scripts.map((s) => `<script src="${chunk(s)}"></script>`).join("")}</html>`;

function network(answers: Record<string, string>) {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url: string) => {
      asked.push(url);
      const body = answers[url];
      return body === undefined
        ? new Response("", { status: 404 })
        : new Response(body);
    },
  };
}

const answers = {
  [chunk("expiry.js")]: "expiry",
  [chunk("orders.js")]: "orders",
  [chunk("same.js")]: "same",
  "/pharmacy/expiry": page("main.js", "expiry.js"),
  "/pharmacy/orders": page("main.js", "orders.js"),
};

describe("saving the pharmacy's screens on the device", () => {
  it("saves every script and page in this build's cache, and asks for nothing twice", async () => {
    const c = fakeCaches();
    const old = await c.caches.open("pharmacy-b1");
    await old.put(chunk("same.js"), new Response("same"));
    const net = network(answers);
    expect(
      await savePharmacyFiles(build, { ...c, fetch: net.fetch, known }),
    ).toBe("all");
    expect([...(c.stores.get("pharmacy-b2")?.keys() ?? [])].sort()).toEqual(
      [...build.files, ...build.pages].sort(),
    );
    // A file the version before already had is copied, not downloaded.
    expect(net.asked).not.toContain(chunk("same.js"));

    const again = network(answers);
    expect(
      await savePharmacyFiles(build, { ...c, fetch: again.fetch, known }),
    ).toBe("all");
    expect(again.asked).toEqual([]);
  });

  it("goes on where it stopped: no page is saved before its scripts", async () => {
    const c = fakeCaches();
    const { [chunk("orders.js")]: _lost, ...some } = answers;
    const net = network(some);
    expect(
      await savePharmacyFiles(build, { ...c, fetch: net.fetch, known }),
    ).toBe("none");
    const saved = [...(c.stores.get("pharmacy-b2")?.keys() ?? [])];
    expect(saved).toContain(chunk("expiry.js"));
    expect(saved.filter((url) => url.startsWith("/pharmacy/"))).toEqual([]);

    const again = network(answers);
    expect(
      await savePharmacyFiles(build, { ...c, fetch: again.fetch, known }),
    ).toBe("all");
    expect(again.asked).not.toContain(chunk("expiry.js"));
  });

  it("leaves out a page of a newer version, whose scripts this device does not have", async () => {
    const c = fakeCaches();
    const net = network({
      ...answers,
      "/pharmacy/orders": page("main.js", "orders-v3.js"),
    });
    expect(
      await savePharmacyFiles(build, { ...c, fetch: net.fetch, known }),
    ).toBe("newer");
    const saved = [...(c.stores.get("pharmacy-b2")?.keys() ?? [])];
    expect(saved).toContain("/pharmacy/expiry");
    expect(saved).not.toContain("/pharmacy/orders");
  });

  it("does nothing without files (development), and never throws offline", async () => {
    const c = fakeCaches();
    const offline = async (): Promise<Response> => {
      throw new TypeError("offline");
    };
    expect(
      await savePharmacyFiles(
        { revision: "dev", pages: [], files: [] },
        { ...c, fetch: offline, known },
      ),
    ).toBe("all");
    expect(c.stores.size).toBe(0);
    expect(
      await savePharmacyFiles(build, { ...c, fetch: offline, known }),
    ).toBe("none");
  });
});

describe("an app update on a device with pharmacy screens", () => {
  const save =
    (c: ReturnType<typeof fakeCaches>, fetch: typeof globalThis.fetch) => () =>
      savePharmacyFiles(build, { ...c, fetch: fetch as never, known });
  const lost = (async () => {
    throw new TypeError("offline");
  }) as typeof globalThis.fetch;

  it("installs only with this build's pharmacy files, all of them", async () => {
    const c = fakeCaches();
    await c.caches.open("pharmacy-b1");
    await expect(installPharmacyFiles(c.caches, save(c, lost))).rejects.toThrow(
      /not saved/,
    );
    // The scripts are there, but a page is not: not whole either.
    const { "/pharmacy/orders": _page, ...some } = answers;
    await expect(
      installPharmacyFiles(c.caches, save(c, network(some).fetch as never)),
    ).rejects.toThrow(/scripts/);
    await installPharmacyFiles(
      c.caches,
      save(c, network(answers).fetch as never),
    );
    expect(c.stores.get("pharmacy-b2")?.size).toBe(5);
    expect(c.stores.has("pharmacy-b1")).toBe(true);
  });

  it("a grocery device installs it without asking for any", async () => {
    const c = fakeCaches();
    await c.caches.open("serwist-precache-v2");
    const net = network(answers);
    await installPharmacyFiles(c.caches, save(c, net.fetch as never));
    expect(net.asked).toEqual([]);
    expect([...c.stores.keys()]).toEqual(["serwist-precache-v2"]);
  });

  it("taking over keeps the unchanged files of the version before, then drops its cache", async () => {
    const c = fakeCaches();
    const old = await c.caches.open("pharmacy-b1");
    await old.put(chunk("same.js"), new Response("same"));
    await old.put(chunk("gone.js"), new Response("gone"));
    await c.caches.open("next-static");
    await dropOldPharmacyCaches(build, c.caches);
    expect([...c.stores.keys()].sort()).toEqual(["next-static", "pharmacy-b2"]);
    expect([...(c.stores.get("pharmacy-b2")?.keys() ?? [])]).toEqual([
      chunk("same.js"),
    ]);
  });

  it("taking over on a grocery device makes no pharmacy cache", async () => {
    const c = fakeCaches();
    await dropOldPharmacyCaches(build, c.caches);
    expect(c.stores.size).toBe(0);
  });
});
