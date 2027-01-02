/**
 * Shared compiler/injector for `apps/chrome/src/compact-bundle.ts`.
 *
 * Chrome serializes the page reader without its imports, so the `pagePrice`
 * rule it judges the page with must be written into its body both when
 * building the extension (`build.ts`) and when evaluating archives locally
 * (`check-archive.ts`, including `--loop` mode).
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build, transform } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "../..");

export const READER_ANCHOR = "// PAGE_PRICE is declared here by the build.";

/** Bundle `page-price.ts` as an inline `PAGE_PRICE` declaration string. */
export async function buildPagePriceRule(): Promise<string> {
  const [priceRule] = (
    await build({
      entryPoints: [join(repo, "packages/schemas/src/values/page-price.ts")],
      bundle: true,
      format: "iife",
      globalName: "rule",
      platform: "browser",
      target: "esnext",
      write: false,
    })
  ).outputFiles;
  return `const PAGE_PRICE = (() => { ${priceRule!.text}\nreturn rule.pagePrice; })();`;
}

/** Replace `READER_ANCHOR` in `compact-bundle.ts` source with `pagePriceDecl`. */
export function injectPagePriceRule(
  source: string,
  pagePriceDecl: string,
): string {
  if (!source.includes(READER_ANCHOR)) {
    throw new Error("compact-bundle.ts lost its PAGE_PRICE anchor");
  }
  return source.replace(READER_ANCHOR, () => pagePriceDecl);
}

/**
 * Compile `compact-bundle.ts` with `PAGE_PRICE` injected into a self-contained
 * script that declares `compactPageBundle` in scope for `page.evaluate`.
 */
export async function buildCompactBundleReader(): Promise<string> {
  const [source, pagePriceDecl] = await Promise.all([
    readFile(join(root, "src/compact-bundle.ts"), "utf8"),
    buildPagePriceRule(),
  ]);
  const injected = injectPagePriceRule(source, pagePriceDecl);
  const { code } = await transform(injected, {
    loader: "ts",
    format: "iife",
    globalName: "reader",
    target: "esnext",
  });
  return code + ";const { compactPageBundle } = reader";
}
