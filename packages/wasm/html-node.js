// Node / Vitest adapter for `@cubby/recipebridge/html`.
import { readFileSync } from "node:fs";

import {
  __cubby_reset_instance,
  compact_email_html as rawCompactEmailHtml,
  extract_readable_markdown as rawExtractReadableMarkdown,
  initSync,
  parse_scraped_recipe as rawParseScrapedRecipe,
  purchase_cues as rawPurchaseCues,
  readable_chars as rawReadableChars,
  strip_footer_lines as rawStripFooterLines,
} from "./html/cubby_html.js";

let compiledModule;
let activeExports;

function getModule() {
  if (!compiledModule) {
    const bytes = readFileSync(
      new URL("./html/cubby_html_bg.wasm", import.meta.url),
    );
    compiledModule = new WebAssembly.Module(bytes);
  }
  return compiledModule;
}

function ensureInstance() {
  if (!activeExports) {
    activeExports = initSync({ module: getModule() });
  }
  return activeExports;
}

function withInstance(fn) {
  ensureInstance();
  try {
    return fn();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      activeExports = undefined;
      __cubby_reset_instance();
    }
    throw error;
  }
}

export function compact_email_html(html) {
  return withInstance(() => rawCompactEmailHtml(html));
}

export function strip_footer_lines(body) {
  return withInstance(() => rawStripFooterLines(body));
}

export function parse_scraped_recipe(body, url) {
  return withInstance(() => rawParseScrapedRecipe(body, url));
}

export function extract_readable_markdown(html) {
  return withInstance(() => rawExtractReadableMarkdown(html));
}

export function purchase_cues(text) {
  return withInstance(() => rawPurchaseCues(text));
}

export function readable_chars(text) {
  return withInstance(() => rawReadableChars(text));
}
