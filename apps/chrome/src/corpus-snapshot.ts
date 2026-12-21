import { bareUrl } from "./api.ts";

export const MAX_NATIVE_FRAME_BYTES = 1024 * 1024;
// Leave space for the URLs, status fields, and the native request ID.
export const CORPUS_HTML_BUDGET = MAX_NATIVE_FRAME_BYTES - 16 * 1024;

// Keep ordinary merchant paths and order numbers. Refuse encoded paths and
// common credential routes or opaque path components.
export const CORPUS_PATH_PATTERN = {
  path: /^(?!.*(?:^|[/._~-])(?:auth|oauth2?|sso|session|token|secret|password|credentials?|verify|reset|magic|signin|sign-in|login|log-in|challenge|checkpoint)(?:[/._~-]|$))(?:\/[a-z0-9._~-]*)*$/iu
    .source,
  // Bound each word separately so a short pack count can appear anywhere.
  slug: /^[a-z]{1,18}(?:-[a-z]{1,18}){2,10}$/u.source,
};

export function corpusPageUrl(value: string | undefined): string | null {
  const bare = bareUrl(value);
  if (!bare) return null;
  const url = new URL(bare);
  // A detail page may have an opaque order key. Keep it out of the reply
  // and continue verifying the actual document by its exact URL and ID.
  const slug = new RegExp(CORPUS_PATH_PATTERN.slug, "u");
  url.pathname = url.pathname
    .split("/")
    .map((part) =>
      /^[a-z0-9_~-]{32,}$/iu.test(part) &&
      !slug.test(part.replace(/^\d{1,3}-|-\d{1,3}(?=-|$)/u, ""))
        ? "_opaque"
        : part,
    )
    .join("/");
  return new RegExp(CORPUS_PATH_PATTERN.path, "iu").test(url.pathname) &&
    !url.pathname
      .split("/")
      .some((part) => part.includes(".") && /[a-z0-9_~-]{32}/iu.test(part))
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
  pathPattern: typeof CORPUS_PATH_PATTERN,
  byteBudget: number,
): { html: string } | { error: "oversize" | "unreadable" } {
  if (location.href !== expectedUrl || !document.body)
    return { error: "unreadable" };

  const route = new RegExp(pathPattern.path, "iu");
  const slug = new RegExp(pathPattern.slug, "u");
  const opaque = /[a-z0-9_~-]{32}/iu;
  const safePath = (path: string) => route.test(path) && !opaque.test(path);
  const omit = new Set(
    "script style template noscript iframe frame object embed svg math canvas video audio input textarea option button datalist output meter progress".split(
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
  const thumbnailCandidates: { index: number; image: HTMLImageElement }[] = [];
  let bytes = 0;
  const escape = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  function wireBytes(chunk: string): number {
    // Count JSON-escaped UTF-8, including literal whitespace and controls.
    // Reserve six bytes for characters a native JSON writer may hex-escape.
    const wire = JSON.stringify(chunk).replace(/[<>&\u2028\u2029]/gu, "______");
    return encoder.encode(wire).length - 2;
  }
  function append(chunk: string): boolean {
    bytes += wireBytes(chunk);
    if (bytes > byteBudget) return false;
    chunks.push(chunk);
    return true;
  }
  function safeHref(raw: string, allowVariant = false): string | null {
    if (raw.length > 2_000 || raw.trimStart().startsWith("#")) return null;
    // Ignore the page's <base> element. Only keep same-origin HTTPS links.
    const url = URL.parse(raw, expectedUrl);
    if (
      !url ||
      url.protocol !== "https:" ||
      url.origin !== location.origin ||
      url.username ||
      url.password ||
      !route.test(url.pathname) ||
      url.pathname
        .split("/")
        .some(
          (part) =>
            opaque.test(part) &&
            !slug.test(part.replace(/^\d{1,3}-|-\d{1,3}(?=-|$)/u, "")),
        )
    )
      return null;
    const query =
      allowVariant && /^\?variant=\d{1,20}$/u.test(url.search)
        ? url.search
        : "";
    return url.origin + url.pathname + query;
  }
  function scrubText(value: string): string {
    return value
      .replace(/https?:\/\/[^\s<>"']+/giu, (url) => safeHref(url) ?? "[link]")
      .replace(
        /\b(?:authorization|bearer|password|passwd|csrf[-_]?token|(?:access|refresh|session|api)[-_ ]?(?:token|key))["']?(?:\s*[:=]\s*|\s+)(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|\S+)/giu,
        "[redacted]",
      );
  }
  function safeLabel(value: string | null): string {
    if (value === null || value.length > 300) return "";
    return scrubText(
      value
        .replace(
          /(?:https?:)?\/\/[^\s<>"']+/giu,
          (url) => safeHref(url) ?? "[link]",
        )
        .replace(
          /\b(?:token|secret|credentials?|signature|sig|key)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/giu,
          "[redacted]",
        ),
    )
      .replace(/[a-z0-9_~+-]{32,}={0,2}/giu, "[redacted]")
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .trim();
  }
  // Count separators as word breaks only in a sized photo name or a
  // directory corroborated by the rendered label. Recheck the whole path.
  function safeImagePath(path: string, alt: string): boolean {
    if (safePath(path)) return true;
    if (
      !/\.(?:jpe?g|webp|avif|png)$/iu.test(path) ||
      /(?:^|[/._~-])(?:sig|signature|key|code|bearer|access|refresh|api)(?:[/._~-]|$)/iu.test(
        path,
      )
    )
      return false;
    const dir = path.lastIndexOf("/") + 1;
    const label =
      alt
        .toLowerCase()
        .match(/[a-z0-9]+/gu)
        ?.join("-") ?? "";
    if (
      label.length >= 32 &&
      /^(?:[a-z]{2,16}-){3,}[a-z0-9]{1,16}$/u.test(label)
    ) {
      for (const part of path.slice(0, dir).split("/")) {
        const suffix = part.slice(label.length);
        if (
          part.toLowerCase().startsWith(label) &&
          /^(?:-[a-z]{2,10}){0,2}$/iu.test(suffix)
        )
          return safePath(
            path.replace(
              "/" + part + "/",
              "/" + part.replaceAll("-", ".") + "/",
            ),
          );
      }
    }
    const name = path.slice(dir);
    return (
      /^[a-z0-9]{1,16}(?:[_-]{1,2}[a-z]{2,16}[0-9]{0,2}){3,10}(?:[_-]\d{1,6})?[_-]\d{2,4}x\d{2,4}\.(?:jpe?g|webp|avif|png)$/iu.test(
        name,
      ) && safePath(path.slice(0, dir) + name.replace(/[_-]/gu, "."))
    );
  }
  function safeImageSrc(image: HTMLImageElement): string | null {
    const raw = image.currentSrc || image.getAttribute("src");
    if (!raw || raw.length > 2_000) return null;
    const url = URL.parse(raw, expectedUrl);
    if (
      !url ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/iu.test(url.hostname) ||
      /[a-z0-9-]{32}/iu.test(url.hostname) ||
      !safeImagePath(url.pathname, image.alt)
    )
      return null;
    return url.origin + url.pathname;
  }
  function writeImage(image: HTMLImageElement): boolean {
    // Keep the row label, but never use a decoded spacer as a product photo.
    const spacer =
      image.naturalWidth > 0 &&
      image.naturalWidth <= 2 &&
      image.naturalHeight > 0 &&
      image.naturalHeight <= 2;
    const src = spacer ? null : safeImageSrc(image);
    let attrs = ` alt="${escape(safeLabel(image.getAttribute("alt")))}"`;
    if (src) attrs += ` src="${escape(src)}"`;
    for (const [name, natural] of [
      ["width", image.naturalWidth],
      ["height", image.naturalHeight],
    ] as const) {
      const declared = image.getAttribute(name);
      const dimension =
        declared && /^\d{1,5}$/u.test(declared) ? declared : natural;
      if (dimension) attrs += ` ${name}="${dimension}"`;
    }
    if (
      src &&
      image.complete &&
      image.naturalWidth &&
      image.naturalHeight &&
      thumbnailCandidates.length < 64
    )
      thumbnailCandidates.push({ index: chunks.length, image });
    return append(`<img${attrs}>`);
  }
  function addThumbnails(): void {
    // Optional image bytes can use spare capacity but never crowd out order markup.
    let remaining = Math.min(128 * 1024, byteBudget - bytes);
    if (!thumbnailCandidates.length || remaining <= 0) return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;
    for (const { index, image } of thumbnailCandidates) {
      const scale = Math.min(
        1,
        160 / Math.max(image.naturalWidth, image.naturalHeight),
      );
      // Assigning dimensions resets the canvas, including its origin-clean flag.
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      try {
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL("image/jpeg", 0.7);
        if (!data.startsWith("data:image/jpeg;base64,")) continue;
        const attr = ` data-cubby-thumbnail="${data}"`;
        const cost = wireBytes(attr);
        if (cost > remaining) continue;
        chunks[index] = chunks[index]!.slice(0, -1) + attr + ">";
        remaining -= cost;
      } catch {
        // Cross-origin pixels without CORS taint the canvas. Keep the image markup.
      }
    }
  }
  function writeVariant(select: HTMLSelectElement): boolean {
    const name = [select.getAttribute("aria-label"), select.name].find(
      (label) =>
        label &&
        /^(?:variant|size|colou?r|style|finish|pattern|material|options\[(?:size|colou?r|style|finish|pattern|material)\])$/iu.test(
          label,
        ),
    );
    if (!name) return true;
    const labels = Array.from(select.selectedOptions)
      .filter(
        (option) =>
          !option.closest('[hidden], [aria-hidden="true"]') &&
          getComputedStyle(option).display !== "none",
      )
      .map((option) => safeLabel(option.label))
      .filter(Boolean);
    if (!labels.length) return true;
    const options = labels.map(
      (label) => `<option selected>${escape(label)}</option>`,
    );
    return append(
      `<select aria-label="${name}"${select.multiple ? " multiple" : ""}>${options.join("")}</select>`,
    );
  }
  // Background tabs can stay on the transparent first frame of a reveal.
  // Keep the rendered subtree only for a running, one-way fade to visible.
  function fadingIn(node: HTMLElement): boolean {
    return node.getAnimations().some((animation) => {
      const effect = animation.effect;
      if (
        animation.playState !== "running" ||
        animation.playbackRate <= 0 ||
        !(effect instanceof KeyframeEffect) ||
        effect.target !== node ||
        effect.pseudoElement
      )
        return false;
      const timing = effect.getTiming();
      if (timing.direction !== "normal" || timing.iterations !== 1)
        return false;
      const frames = effect.getKeyframes();
      return (
        Number(frames[0]?.opacity) === 0 && Number(frames.at(-1)?.opacity) > 0
      );
    });
  }
  function write(node: Node, depth: number, imagesOnly = false): boolean {
    if (depth > 128) return false;
    if (node.nodeType === Node.TEXT_NODE) {
      if (imagesOnly) return true;
      const value = node.nodeValue ?? "";
      if (value.length > byteBudget - bytes) return false;
      return append(escape(scrubText(value)));
    }
    if (!(node instanceof HTMLElement)) return true;
    const tag = node.localName;
    if (
      omit.has(tag) ||
      node.hidden ||
      node.hasAttribute("contenteditable") ||
      node.hasAttribute("data-private") ||
      node.hasAttribute("data-sensitive")
    )
      return true;
    // A redundant thumbnail link may be visible but skipped by screen readers.
    // Preserve its rendered images without copying the link or hidden prose.
    if (node.getAttribute("aria-hidden") === "true") {
      if (tag !== "a" || node.getAttribute("tabindex") !== "-1") return true;
      imagesOnly = true;
    }
    const style = getComputedStyle(node);
    if (
      style.display === "none" ||
      style.visibility !== "visible" ||
      (style.opacity === "0" && !fadingIn(node)) ||
      style.contentVisibility === "hidden"
    )
      return true;

    if (node instanceof HTMLImageElement) {
      if (imagesOnly && !node.getClientRects().length) return true;
      return writeImage(node);
    }
    if (node instanceof HTMLSelectElement)
      return imagesOnly || writeVariant(node);

    const keep = !imagesOnly && markup.has(tag);
    if (keep) {
      let attrs = "";
      if (tag === "a") {
        const raw = node.getAttribute("href");
        const href = raw ? safeHref(raw, true) : null;
        if (href) attrs = ` href="${escape(href)}"`;
      }
      if (tag === "td" || tag === "th") {
        for (const name of ["rowspan", "colspan"]) {
          const span = node.getAttribute(name);
          if (span && /^\d{1,3}$/u.test(span)) attrs += ` ${name}="${span}"`;
        }
        const label = safeLabel(node.getAttribute("data-label"));
        if (label) attrs += ` data-label="${escape(label)}"`;
      }
      if (tag === "time") {
        const datetime = node.getAttribute("datetime");
        if (
          datetime &&
          /^(?:\d{4}-\d{2}(?:-\d{2})?|\d{4}-W\d{2}|\d{2}-\d{2}|\d{4}|(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?)$/u.test(
            datetime,
          )
        )
          attrs += ` datetime="${datetime}"`;
      }
      if (!append(`<${tag}${attrs}>`)) return false;
    }
    for (const child of node.childNodes) {
      if (!write(child, depth + 1, imagesOnly)) return false;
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
  addThumbnails();
  return { html: chunks.join("") };
}
