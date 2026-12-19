import { bareUrl } from "./api.ts";

export const MAX_NATIVE_FRAME_BYTES = 1024 * 1024;
// Leave space for the URLs, status fields, and the native request ID.
export const CORPUS_HTML_BUDGET = MAX_NATIVE_FRAME_BYTES - 16 * 1024;

// Keep ordinary merchant paths and order numbers. Refuse encoded paths and
// common credential routes or opaque path components.
export const CORPUS_PATH_PATTERN =
  /^(?!.*(?:^|[/._~-])(?:auth|oauth2?|sso|session|token|secret|password|credentials?|verify|reset|magic|signin|sign-in|login|log-in|challenge|checkpoint)(?:[/._~-]|$))(?!.*[a-z0-9_~-]{32})(?:\/[a-z0-9._~-]*)*$/iu
    .source;

export function corpusPageUrl(value: string | undefined): string | null {
  const bare = bareUrl(value);
  if (!bare) return null;
  const url = new URL(bare);
  // A detail page may have an opaque order key. Keep it out of the reply
  // and continue verifying the actual document by its exact URL and ID.
  url.pathname = url.pathname.replace(
    /\/[a-z0-9_~-]{32,}(?=\/|$)/giu,
    "/_opaque",
  );
  return new RegExp(CORPUS_PATH_PATTERN, "iu").test(url.pathname)
    ? url.href
    : null;
}

export type CorpusSnapshot = {
  pageUrl: string;
  challenge: boolean;
  html: string;
};

/** Chrome serializes this function into the isolated world. */
export function readCorpusHtml(
  expectedUrl: string,
  pathPattern: string,
  byteBudget: number,
): { html: string } | { error: "oversize" | "unreadable" } {
  if (location.href !== expectedUrl || !document.body)
    return { error: "unreadable" };

  const safePath = new RegExp(pathPattern, "iu");
  const omit = new Set(
    "script style template noscript iframe frame object embed svg math canvas video audio input textarea select option button datalist output meter progress".split(
      " ",
    ),
  );
  const markup = new Set(
    "main article section header footer nav aside div span p h1 h2 h3 h4 h5 h6 table caption colgroup col thead tbody tfoot tr th td ul ol li dl dt dd a strong em b i small sup sub time address blockquote pre code br hr details summary figure figcaption".split(
      " ",
    ),
  );
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let bytes = 0;
  const escape = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  function append(chunk: string): boolean {
    // Count JSON-escaped UTF-8, including literal whitespace and controls.
    // Reserve six bytes for characters a native JSON writer may hex-escape.
    const wire = JSON.stringify(chunk).replace(/[<>&\u2028\u2029]/gu, "______");
    bytes += encoder.encode(wire).length - 2;
    if (bytes > byteBudget) return false;
    chunks.push(chunk);
    return true;
  }
  function safeHref(raw: string): string | null {
    if (raw.length > 2_000 || raw.trimStart().startsWith("#")) return null;
    // Ignore the page's <base> element. Only keep same-origin HTTPS links.
    const url = URL.parse(raw, expectedUrl);
    if (
      !url ||
      url.protocol !== "https:" ||
      url.origin !== location.origin ||
      url.username ||
      url.password ||
      !safePath.test(url.pathname)
    )
      return null;
    return url.origin + url.pathname;
  }
  function write(node: Node, depth: number): boolean {
    if (depth > 128) return false;
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? "";
      if (value.length > byteBudget - bytes) return false;
      const scrubbed = value
        .replace(/https?:\/\/[^\s<>"']+/giu, (url) => safeHref(url) ?? "[link]")
        .replace(
          /\b(?:authorization|bearer|password|passwd|csrf[-_]?token|(?:access|refresh|session|api)[-_ ]?(?:token|key))["']?(?:\s*[:=]\s*|\s+)(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|\S+)/giu,
          "[redacted]",
        );
      return append(escape(scrubbed));
    }
    if (!(node instanceof HTMLElement)) return true;
    const tag = node.localName;
    if (
      omit.has(tag) ||
      node.hidden ||
      node.hasAttribute("contenteditable") ||
      node.getAttribute("aria-hidden") === "true"
    )
      return true;
    const style = getComputedStyle(node);
    if (
      style.display === "none" ||
      style.visibility !== "visible" ||
      style.opacity === "0" ||
      style.contentVisibility === "hidden"
    )
      return true;

    const keep = markup.has(tag);
    if (keep) {
      let attrs = "";
      if (tag === "a") {
        const raw = node.getAttribute("href");
        const href = raw ? safeHref(raw) : null;
        if (href) attrs = ` href="${escape(href)}"`;
      }
      if (tag === "td" || tag === "th") {
        for (const name of ["rowspan", "colspan"]) {
          const span = node.getAttribute(name);
          if (span && /^\d{1,3}$/u.test(span)) attrs += ` ${name}="${span}"`;
        }
      }
      if (!append(`<${tag}${attrs}>`)) return false;
    }
    for (const child of node.childNodes) {
      if (!write(child, depth + 1)) return false;
    }
    return (
      !keep ||
      tag === "br" ||
      tag === "hr" ||
      tag === "col" ||
      append(`</${tag}>`)
    );
  }

  if (
    !append("<!doctype html><html><body>") ||
    !write(document.body, 0) ||
    !append("</body></html>")
  )
    return { error: "oversize" };
  return { html: chunks.join("") };
}
