// Run outside the test runner so a failed check never saves page snapshots.
import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { transform } from "esbuild";
import { pathToFileURL } from "node:url";
import { initSync, json_ld_schema } from "@cubby/recipebridge/capture-web";
import { bundleLimits } from "../src/bundle-limits.ts";
import { chromium, type Page } from "@playwright/test";
import { compactPageBundle, type PageBundle } from "../src/compact-bundle.ts";
import {
  CORPUS_HTML_BUDGET,
  CORPUS_PATH_PATTERN,
  readCorpusHtml,
} from "../src/corpus-snapshot.ts";
import { settleImages } from "../src/page-archive.ts";

const files = process.argv.slice(2);
const loop = files[0] === "--loop";
if (loop) files.shift();
const scale = files[0]?.startsWith("--scale=")
  ? Number(files.shift()?.slice(8))
  : 1;
if (
  process.env.CI ||
  !(scale >= 1 && scale <= 4) ||
  !files.length ||
  files.some((file) => !file.endsWith(".mhtml"))
)
  throw new Error(
    "Pass [--loop] [--scale=1..4] and local .mhtml files outside CI.",
  );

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
async function archiveAddress(file: string) {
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
  return address ? new URL(address).href : null;
}

async function orderEvidence(page: Page, href: string | null, reader: string) {
  if (!href) return null;
  const limits = bundleLimits("investigation", json_ld_schema(), href);
  const bundle = await page.evaluate<PageBundle>(
    `((location) => { ${reader}; return compactPageBundle(${JSON.stringify(limits)}) })(new URL(${JSON.stringify(href)}))`,
  );
  const rows = bundle.orderRows.filter((row) => !row.conflictingDetail);
  const links = rows.map((row) => JSON.stringify([row.orderId, row.detailUrl]));
  const images = (bundle.positions ?? [])
    .filter((point) => "image" in point)
    .map(({ offset, image }) =>
      JSON.stringify([offset, bundle.candidateImageUrls[image]]),
    );
  const digest = (pairs: string[]) =>
    pairs.length
      ? createHash("sha256").update(pairs.join("\n")).digest("hex")
      : null;
  return {
    // Unlike the sorted order links, these fields depend on rendered order.
    renderedDigest: digest([
      JSON.stringify([
        bundle.compactText,
        bundle.links,
        bundle.candidateImageUrls,
        bundle.candidateImageMetadata,
        bundle.positions,
      ]),
    ]),
    orderLinks: {
      pairs: links.length,
      conflicts: bundle.orderRows.length - rows.length,
      digest: digest(links.sort()),
    },
    orderPhotos: {
      candidates: bundle.candidateImageUrls.length,
      rows: bundle.orderRows.length,
      occurrences: images.length,
      digest: digest(images),
    },
  };
}

// Recompile just the self-contained injected function on each edit.
async function readSource() {
  const source = await readFile(
    new URL("../src/compact-bundle.ts", import.meta.url),
    "utf8",
  );
  const { code } = await transform(source, {
    loader: "ts",
    format: "iife",
    globalName: "reader",
  });
  return code + ";const { compactPageBundle } = reader";
}
const retained: { page: Page; href: string; baseline: string }[] = [];
const browser = await chromium.launch({
  channel: "chromium",
  args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
});
try {
  const initial = "const compactPageBundle = " + compactPageBundle.toString();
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
      const href = await archiveAddress(file);
      if (loop && !href) {
        console.error("Missing HTTPS snapshot address for archive", index + 1);
        process.exitCode = 1;
        continue;
      }
      const orders = await orderEvidence(page, href, initial);
      if (loop && href)
        retained.push({ page, href, baseline: JSON.stringify(orders) });
      console.log(
        JSON.stringify({
          archive: index + 1,
          scale,
          images,
          renderedDigest: orders?.renderedDigest ?? null,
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
      if (!loop) await page.close();
    }
  }
  if (loop && retained.length === files.length) {
    console.error(
      "Edit compact-bundle.ts and press Enter to reread. Ctrl-D exits.",
    );
    for await (const _line of createInterface({ input: process.stdin })) {
      const start = performance.now();
      const results: string[] = [];
      let archive = 0;
      try {
        const reader = await readSource();
        for (const [index, { page, href, baseline }] of retained.entries()) {
          archive = index + 1;
          const orders = await orderEvidence(page, href, reader);
          results.push(
            JSON.stringify({
              archive,
              changed: JSON.stringify(orders) !== baseline,
              ...orders,
            }),
          );
        }
      } catch {
        if (archive) console.error("Reader failed on archive", archive);
        else console.error("Could not compile compact-bundle.ts");
        process.exitCode = 1;
        continue;
      }
      for (const result of results) console.log(result);
      console.log(
        JSON.stringify({ elapsedMs: Math.round(performance.now() - start) }),
      );
    }
  }
} finally {
  await browser.close();
}
