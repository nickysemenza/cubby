// Cloudflare Worker adapter for `@cubby/recipebridge/html`.
// Instantiates lazily on first HTML/email call so non-HTML Worker isolates
// never pay `html5ever`/`scraper` startup or memory overhead.
import module from "./html/cubby_html_bg.wasm";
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

let activeExports;

function ensureInstance() {
  if (!activeExports) {
    activeExports = initSync({ module });
  }
  return activeExports;
}

function withInstance(fn) {
  ensureInstance();
  try {
    return fn();
  } catch (error) {
    // Only drop on WebAssembly runtime traps; normal Rust `Result::Err`
    // rejections (string errors from `parse_scraped_recipe`) leave the instance intact.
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
