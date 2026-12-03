// What each route shows before hydration: the streamed document with every
// script request blocked. Inline scripts still run, so React's streamed
// Suspense swaps and the SSR query stream apply; the client bundle never does.
// Usage: tsx tooling/checks/first-screen-sweep.ts <origin> <routes.txt> <out.json>
import { readFile, writeFile } from "node:fs/promises";
import { chromium, request } from "@playwright/test";

const [origin = "http://localhost:3000", routesFile, out] =
  process.argv.slice(2);
if (!routesFile || !out)
  throw new Error("usage: <origin> <routes.txt> <out.json>");
const routes = (await readFile(routesFile, "utf8")).split("\n").filter(Boolean);

const auth = await request.newContext({ baseURL: origin });
const login = await auth.get("/__dev/login?next=/", { maxRedirects: 0 });
if (login.status() !== 303) throw new Error("Synthetic local login failed");
const storageState = await auth.storageState();
await auth.dispose();

const browser = await chromium.launch();
const measure = async (path: string, scripts: boolean) => {
  const context = await browser.newContext({ baseURL: origin, storageState });
  const page = await context.newPage();
  if (!scripts)
    await page.route("**/*", (r) =>
      r.request().resourceType() === "script" ? r.abort() : r.continue(),
    );
  const started = Date.now();
  const response = await page.goto(path, {
    waitUntil: "load",
    timeout: 60_000,
  });
  if (scripts)
    await page
      .waitForLoadState("networkidle", { timeout: 30_000 })
      .catch(() => {});
  // React batches streamed Suspense reveals on a short timer that can outlast
  // `load`; wait until no completed segment is still parked hidden.
  else
    await page
      .waitForFunction(
        `!document.querySelector('div[hidden][id^="S:"]')`,
        null,
        { timeout: 3_000 },
      )
      .catch(() => {});
  // A string, not a function: tsx's keepNames wraps functions in __name.
  // SAFETY: the evaluated expression returns exactly this object.
  const result = (await page.evaluate(`(() => {
    const main = document.querySelector("main") ?? document.body;
    const skeletons = [...main.querySelectorAll('[data-slot="skeleton"]')]
      .filter((el) => el.offsetParent !== null).length;
    return { skeletons, text: main.innerText.replace(/\\s+/g, " ").trim().length };
  })()`)) as { skeletons: number; text: number };
  await context.close();
  return {
    status: response?.status() ?? 0,
    ms: Date.now() - started,
    ...result,
  };
};

const rows = [];
for (const path of routes) {
  try {
    const before = await measure(path, false);
    const after = await measure(path, true);
    rows.push({ path, before, after });
    console.log(
      `${path.padEnd(36)} pre: ${String(before.skeletons).padStart(3)} skel ${String(before.text).padStart(6)} chars | hydrated: ${String(after.skeletons).padStart(3)} skel ${String(after.text).padStart(6)} chars`,
    );
  } catch (error) {
    rows.push({ path, error: String(error).slice(0, 200) });
    console.log(`${path.padEnd(36)} error ${String(error).slice(0, 120)}`);
  }
}
await browser.close();
await writeFile(out, JSON.stringify(rows, null, 2));
