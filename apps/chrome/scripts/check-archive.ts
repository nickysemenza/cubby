// Run outside the test runner so a failed check never saves page snapshots.
import { pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";
import {
  CORPUS_HTML_BUDGET,
  CORPUS_PATH_PATTERN,
  readCorpusHtml,
} from "../src/corpus-snapshot.ts";
import { settleImages } from "../src/page-archive.ts";

const files = process.argv.slice(2);
if (
  process.env.CI ||
  !files.length ||
  files.some((file) => !file.endsWith(".mhtml"))
)
  throw new Error("Pass local .mhtml files outside CI.");

const browser = await chromium.launch({
  channel: "chromium",
  args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
});
try {
  for (const [index, file] of files.entries()) {
    const page = await browser.newPage({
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
      console.log(
        JSON.stringify({
          archive: index + 1,
          images,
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
