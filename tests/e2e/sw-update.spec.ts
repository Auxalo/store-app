import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, type Page, test } from "@playwright/test";

/**
 * An app update as a browser sees it. The app is opened through a small proxy that can serve a
 * "new version" of the service worker (one more line in sw.js) and lose the pharmacy's scripts.
 */

let server: Server;
let origin: string;
/** Changes sw.js: the browser then finds an update. */
let version = 0;
/** Requests for these paths fail. */
let lost: string[] = [];

test.beforeEach(async ({ baseURL }) => {
  version = 0;
  lost = [];
  server = createServer(async (req, res) => {
    const path = req.url ?? "/";
    try {
      if (lost.includes(path)) throw new Error("lost");
      const answer = await fetch(`${baseURL}${path}`, { redirect: "manual" });
      let body = Buffer.from(await answer.arrayBuffer());
      if (path === "/serwist/sw.js")
        body = Buffer.concat([body, Buffer.from(`\n// ${version}\n`)]);
      const headers = Object.fromEntries(
        [...answer.headers].filter(
          ([name]) =>
            !/^(content-encoding|content-length|transfer-encoding|connection|keep-alive)$/.test(
              name,
            ),
        ),
      );
      res.writeHead(answer.status, headers).end(body);
    } catch {
      res.writeHead(503).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function installed(page: Page) {
  await page.goto(`${origin}/login`);
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), {
      timeout: 60_000,
    })
    .toBe(true);
}

/** Looks for an update and waits until its worker is waiting, or has failed to install. */
const update = (page: Page) =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const found = new Promise<ServiceWorker | null>((resolve) =>
      registration.addEventListener(
        "updatefound",
        () => resolve(registration.installing),
        { once: true },
      ),
    );
    await registration.update().catch(() => undefined);
    const worker = await found;
    while (worker && !["installed", "redundant"].includes(worker.state))
      await new Promise((resolve) => setTimeout(resolve, 50));
    return worker?.state;
  });

test("a version already waiting when the page opens is offered, every time", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await installed(page);
  version = 1;
  expect(await update(page)).toBe("installed");
  for (let i = 0; i < 6; i++) {
    await page.reload();
    await expect(page.getByText("নতুন সংস্করণ প্রস্তুত।")).toHaveCount(1);
  }
});

test("a pharmacy device takes an update only whole, its own screens too", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await installed(page);
  // This device has pharmacy screens of some version.
  await page.evaluate(() => caches.open("pharmacy-before"));
  const worker = await (await fetch(`${baseURL}/serwist/sw.js`)).text();
  const files = (/files:\[("[^\]]*")\]/.exec(worker)?.[1] ?? "")
    .split(",")
    .map((f) => f.replaceAll('"', ""));
  expect(files.length).toBeGreaterThan(5);

  version = 1;
  lost = [files[3]];
  expect(await update(page)).toBe("redundant");
  expect(
    await page.evaluate(
      async () => (await navigator.serviceWorker.ready).waiting,
    ),
  ).toBeNull();

  // The signal is back: the next look for an update has everything.
  lost = [];
  version = 2;
  expect(await update(page)).toBe("installed");
  const saved = await page.evaluate(async () => {
    const own = (await caches.keys()).find(
      (n) => n.startsWith("pharmacy-") && n !== "pharmacy-before",
    );
    return (await (await caches.open(own as string)).keys()).map(
      (r) => new URL(r.url).pathname,
    );
  });
  expect(saved).toEqual(
    expect.arrayContaining([...files, "/pharmacy/expiry", "/pharmacy/orders"]),
  );
});
