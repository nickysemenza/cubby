/**
 * Readable Markdown from fetched HTML, and the semantic check that tells a
 * real page from a JavaScript or bot-challenge shell.
 */

const MIN_DIRECT_HTML_TEXT_CHARS = 120;
const CHALLENGE_CHECK_MAX_CHARS = 1_500;

export const CHALLENGE_SHELL_PATTERNS = [
  /\b(?:enable|turn on)\s+javascript\b/iu,
  /\bjavascript\s+(?:is\s+required|must\s+be\s+enabled)\b/iu,
  /\b(?:checking your browser|just a moment|verify you are human|are you a robot|robot or human|pardon our interruption|access denied|attention required)\b/iu,
  /\bplease\s+enable\s+cookies\b/iu,
];

const decodeHtmlEntities = (text: string): string =>
  text
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&apos;/giu, "'");

export function htmlToReadableMarkdown(html: string): {
  title: string | null;
  markdown: string;
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/gu, ""))
        .replace(/\s+/gu, " ")
        .trim() || null
    : null;

  let text = html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(
      /<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/giu,
      " ",
    )
    .replace(
      /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/giu,
      (_, level: string, inner: string) => {
        const heading = decodeHtmlEntities(inner.replace(/<[^>]+>/gu, ""))
          .replace(/\s+/gu, " ")
          .trim();
        return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "";
      },
    )
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu,
      (_, href: string, inner: string) => {
        const label = decodeHtmlEntities(inner.replace(/<[^>]+>/gu, ""))
          .replace(/\s+/gu, " ")
          .trim();
        if (!label) return "";
        const safeHref = href.trim();
        if (
          (safeHref.startsWith("https://") ||
            safeHref.startsWith("http://") ||
            safeHref.startsWith("/")) &&
          safeHref !== label
        ) {
          return `[${label}](${safeHref})`;
        }
        return label;
      },
    )
    .replace(/<li\b[^>]*>/giu, "\n- ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:td|th)>/giu, " | ")
    .replace(
      /<\/(?:p|div|section|article|main|header|footer|aside|nav|ul|ol|li|tr|table|blockquote|pre|dl|dt|dd)>/giu,
      "\n",
    )
    .replace(/<[^>]+>/gu, " ");

  text = decodeHtmlEntities(text)
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return { title, markdown: text };
}

export function detectJsShellOrChallenge(
  markdown: string,
  rawHtml: string,
): string | null {
  const nonWhitespaceLength = markdown.replace(/\s+/gu, "").length;
  if (nonWhitespaceLength === 0) {
    return "direct fetch returned empty HTML content";
  }
  if (
    nonWhitespaceLength < CHALLENGE_CHECK_MAX_CHARS &&
    CHALLENGE_SHELL_PATTERNS.some((pattern) => pattern.test(markdown))
  ) {
    return "direct fetch returned a JavaScript or bot-challenge shell";
  }
  if (
    nonWhitespaceLength < MIN_DIRECT_HTML_TEXT_CHARS &&
    /<script\b/iu.test(rawHtml)
  ) {
    return `direct fetch returned a minimal JS shell (${nonWhitespaceLength} chars)`;
  }
  return null;
}
