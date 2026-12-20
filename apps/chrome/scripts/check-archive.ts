// Run outside the test runner so a failed check never saves page snapshots.
import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { initSync, json_ld_schema } from "@cubby/recipebridge/capture-web";
import {
  BROWSER_COMMAND_MAX_IMAGES,
  BROWSER_COMMAND_MAX_TEXT_CHARS,
} from "@cubby/schemas/values/browser-capture";
import { chromium, type Page } from "@playwright/test";
import { compactPageBundle, type PageBundle } from "../src/compact-bundle.ts";
import { isSharedCommercePage, orderLinkDomain } from "../src/deny-list.ts";
import {
  CORPUS_HTML_BUDGET,
  CORPUS_PATH_PATTERN,
  readCorpusHtml,
} from "../src/corpus-snapshot.ts";
import { settleImages } from "../src/page-archive.ts";

const files = process.argv.slice(2);
const scale = files[0]?.startsWith("--scale=")
  ? Number(files.shift()?.slice(8))
  : 1;
if (
  process.env.CI ||
  !(scale >= 1 && scale <= 4) ||
  !files.length ||
  files.some((file) => !file.endsWith(".mhtml"))
)
  throw new Error("Pass [--scale=1..4] and local .mhtml files outside CI.");

initSync({
  module: await readFile(
    new URL(
      "cubby_capture_bg.wasm",
      import.meta.resolve("@cubby/recipebridge/capture-web"),
    ),
  ),
});

// Keep the offline document at file://. Only the injected reader needs the
// original address to recognize the list and resolve relative order links.
async function orderEvidence(page: Page, file: string) {
  const handle = await open(file, "r");
  const header = Buffer.alloc(8192);
  try {
    await handle.read(header);
  } finally {
    await handle.close();
  }
  const address = /^Snapshot-Content-Location: (https:\/\/[^\r\n]+)/imu.exec(
    header.toString().split(/\r?\n\r?\n/u, 1)[0] ?? "",
  )?.[1];
  if (!address) return null;
  const href = new URL(address).href;
  const limits: Parameters<typeof compactPageBundle>[0] = {
    mode: "evidence",
    text: BROWSER_COMMAND_MAX_TEXT_CHARS,
    imageLimit: BROWSER_COMMAND_MAX_IMAGES,
    recipeHtml: 0,
    jsonLdSchema: json_ld_schema(),
    orderLinkDomain: orderLinkDomain(href),
    sharedHistory: isSharedCommercePage(href) ? href : undefined,
  };
  const bundle = await page.evaluate<PageBundle>(
    `((location) => (${compactPageBundle.toString()})(${JSON.stringify(limits)}))(new URL(${JSON.stringify(href)}))`,
  );
  const rows = bundle.orderRows.filter((row) => !row.conflictingDetail);
  const links = rows.map((row) => JSON.stringify([row.orderId, row.detailUrl]));
  const images = rows.flatMap((row) =>
    (row.imageSrcs ?? []).map((src) => JSON.stringify([row.orderId, src])),
  );
  const digest = (pairs: string[]) =>
    pairs.length
      ? createHash("sha256").update(pairs.sort().join("\n")).digest("hex")
      : null;
  return {
    orderLinks: {
      pairs: links.length,
      conflicts: bundle.orderRows.length - rows.length,
      digest: digest(links),
    },
    orderPhotos: {
      candidates: bundle.candidateImageUrls.length,
      rows: bundle.orderRows.length,
      pairs: images.length,
      digest: digest(images),
    },
  };
}

const browser = await chromium.launch({
  channel: "chromium",
  args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
});
try {
  for (const [index, file] of files.entries()) {
    const page = await browser.newPage({
      deviceScaleFactor: scale,
      offline: true,
      javaScriptEnabled: false,
      serviceWorkers: "block",
    });
    try {
      const url = pathToFileURL(file).href;
      await page
        .context()
        .route("**/*", (route) =>
          route.request().url() === url ? route.continue() : route.abort(),
        );
      await page.goto(url);
      if (page.url() !== url) throw new Error("Unexpected navigation");
      const images = await page.evaluate<
        Awaited<ReturnType<typeof settleImages>>
      >(`(${settleImages.toString()})(${JSON.stringify(url)},"inspect")`);
      const snapshot = await page.evaluate<ReturnType<typeof readCorpusHtml>>(
        `(${readCorpusHtml.toString()})(${JSON.stringify(url)},${JSON.stringify(CORPUS_PATH_PATTERN)},${CORPUS_HTML_BUDGET})`,
      );
      if (!images || !("html" in snapshot))
        throw new Error("Unreadable archive");
      const tags = snapshot.html.match(/<img [^>]*>/gu) ?? [];
      const urls = tags.filter((tag) => tag.includes(' src="https:')).length;
      const orders = await orderEvidence(page, file);
      console.log(
        JSON.stringify({
          archive: index + 1,
          scale,
          images,
          orderPhotos: orders?.orderPhotos ?? null,
          orderLinks: orders?.orderLinks ?? null,
          snapshotImages: tags.length,
          urls,
        }),
      );
      if (!urls || images.placeholders) process.exitCode = 1;
    } catch {
      console.error("Cannot inspect archive", index + 1);
      process.exitCode = 1;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
