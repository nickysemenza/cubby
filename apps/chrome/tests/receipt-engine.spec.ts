import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Worker,
} from "@playwright/test";

import {
  extractAmazonOrder,
  type ExtractionResult,
} from "../src/extract-amazon.ts";
import { freshReceipt } from "../src/fresh.ts";
import { wholeFoodsReceipt } from "../src/grocery.ts";

/**
 * The receipt engine inside a real MV3 service worker: the built extension,
 * its shipped content security policy and the copied
 * `@cubby/schemas/receipt-validator` module. The Worker's unit tests read the
 * same vectors, so the extension and Cubby answer for the same payloads.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const fixtures = join(root, "tests", "fixtures");

type Order = Extract<ExtractionResult, { ok: true }>["order"];
type Receipt = {
  name: string;
  refusal: string | null;
  base: string;
  set?: Record<string, unknown>;
  unset?: string[];
  fixture?: string;
  edits?: [find: string, replacement: string][];
  fingerprint?: string;
};
type Golden = {
  usd: [text: string, cents: number | null][];
  orders: Record<string, Order>;
  receipts: Receipt[];
};
type Probe = {
  validateReceipt(result: ExtractionResult): ExtractionResult;
  parsePrintedUsd(text: string): number;
};

let golden: Golden;
let context: BrowserContext;
let worker: Worker;
let scratch: string;

test.beforeAll(async () => {
  golden = JSON.parse(
    await readFile(
      join(
        root,
        "../../packages/schemas/src/__fixtures__/receipt-vectors.json",
      ),
      "utf8",
    ),
  ) as Golden;
  // The build exactly as shipped, except that the worker is a probe exposing
  // the engine: `background.js` keeps its imports private, and a service
  // worker cannot `import()` on request.
  scratch = await mkdtemp(join(tmpdir(), "cubby-receipt-vectors-"));
  const extension = join(scratch, "extension");
  await cp(dist, extension, { recursive: true });
  await writeFile(
    join(extension, "receipt-probe.js"),
    [
      'import { validateReceipt } from "./receipt-engine.js";',
      'import { parsePrintedUsd } from "./receipt-validator.js";',
      "self.receiptEngine = { validateReceipt, parsePrintedUsd };",
      "",
    ].join("\n"),
  );
  const manifestPath = join(extension, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    background: { service_worker: string };
  };
  manifest.background.service_worker = "receipt-probe.js";
  await writeFile(manifestPath, JSON.stringify(manifest));
  // A disposable profile: never the member's own Chrome profile.
  context = await chromium.launchPersistentContext(join(scratch, "profile"), {
    channel: "chromium",
    headless: true,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--host-resolver-rules=EXCLUDE 127.0.0.1, EXCLUDE localhost, MAP * ~NOTFOUND",
    ],
  });
  worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
});

test.afterAll(async () => {
  await context?.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

/** A golden receipt's payload: its base order after the case's changes. */
function payload({ base, set = {}, unset = [] }: Receipt): Order {
  const order = structuredClone(golden.orders[base]!);
  const within = (pointer: string) => {
    const keys = pointer.slice(1).split("/");
    const key = keys.pop()!;
    let node = order as unknown as Record<string, unknown>;
    for (const step of keys) node = node[step] as Record<string, unknown>;
    return [node, key] as const;
  };
  for (const [pointer, value] of Object.entries(set)) {
    const [node, key] = within(pointer);
    if (Array.isArray(node) && key === "-") node.push(value);
    else node[key] = value;
  }
  for (const pointer of unset) {
    const [node, key] = within(pointer);
    delete node[key];
  }
  return order;
}

/** Runs the engine in the worker and reports whether it kept the object. */
const validate = (result: ExtractionResult) =>
  worker.evaluate((input) => {
    const { receiptEngine } = self as unknown as { receiptEngine: Probe };
    const output = receiptEngine.validateReceipt(input);
    return { output, same: output === input };
  }, result);

const verdictOf = (refusal: string | null, order: Order) =>
  refusal === null
    ? { output: { ok: true, order }, same: true }
    : { output: { ok: false, reason: refusal }, same: false };

test("golden receipts get the shared verdict in the service worker", async () => {
  for (const receipt of golden.receipts) {
    const order = payload(receipt);
    expect(await validate({ ok: true, order }), receipt.name).toEqual(
      verdictOf(receipt.refusal, order),
    );
  }
  // A refusal the page already made is not the engine's to revisit.
  const refused = { ok: false, reason: "sign_in_required" } as const;
  expect(await validate(refused)).toEqual({ output: refused, same: true });
});

test("golden printed USD amounts parse to their cents in the service worker", async () => {
  const cents = await worker.evaluate(
    (texts) => {
      const { receiptEngine } = self as unknown as { receiptEngine: Probe };
      const parsed = texts.map((text) => receiptEngine.parsePrintedUsd(text));
      // NaN does not survive the trip back to the test.
      return parsed.map((value) => (Number.isNaN(value) ? null : value));
    },
    golden.usd.map(([text]) => text),
  );
  expect(cents).toEqual(golden.usd.map(([, expected]) => expected));
});

test("page readings keep their payload and fingerprint, and the worker decides whether they add up", async () => {
  const page = await context.newPage();
  const html = new Map<string, string>();
  await page.route("https://www.amazon.com/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: html.get(new URL(route.request().url()).pathname) ?? "",
    }),
  );
  await page.route("https://m.media-amazon.com/**", (route) => route.abort());
  const readers = [
    ["/uff/", freshReceipt],
    ["/fopo/", wholeFoodsReceipt],
    ["/", extractAmazonOrder],
  ] as const;
  const read = golden.receipts.filter((receipt) => receipt.fixture);
  expect(read.length).toBeGreaterThan(0);
  for (const receipt of read) {
    const { name, refusal, fixture, edits, fingerprint } = receipt;
    const order = payload(receipt);
    const url = new URL(order.pageUrl);
    let body = await readFile(join(fixtures, fixture!), "utf8");
    for (const [find, replacement] of edits ?? []) {
      expect(body, name).toContain(find);
      body = body.replace(find, replacement);
    }
    html.set(url.pathname, body);
    await page.goto(url.href);
    const reader = readers.find(([prefix]) =>
      url.pathname.startsWith(prefix),
    )![1];
    // Chrome injects the function's source; so does this.
    const result = (await page.evaluate(
      `(${reader.toString()})("test", ${JSON.stringify(url.href)})`,
    )) as ExtractionResult;
    expect(result, name).toEqual({ ok: true, order });
    if (!result.ok) continue;
    // The fingerprint the worker has always stored for this reading.
    if (fingerprint !== undefined)
      expect(
        createHash("sha256")
          .update(
            JSON.stringify({
              ...result.order,
              extractorVersion: "amazon-0.1.0",
            }),
          )
          .digest("hex"),
        name,
      ).toBe(fingerprint);
    expect(await validate(result), name).toEqual(verdictOf(refusal, order));
  }
});
