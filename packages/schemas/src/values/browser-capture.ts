export const BROWSER_COMMAND_MAX_IMAGES = 40;
export const BROWSER_COMMAND_NAVIGATION_LINKS = 40;
export const BROWSER_COMMAND_MAX_LINKS =
  BROWSER_COMMAND_NAVIGATION_LINKS + BROWSER_COMMAND_MAX_IMAGES;
export const BROWSER_COMMAND_MAX_TEXT_CHARS = 24_000;

/**
 * Pure browser-capture helpers shared between the Chrome extension and the
 * Cubby server so both reject the same error-page titles deterministically.
 */

const ERROR_TITLE_SEGMENT =
  /^(?:(?:http\s+)?(?:error\s*)?(?:400|401|403|404|410|429|500|502|503|504)(?:\s*[:–—-]?\s*(?:error|bad\s+request|unauthorized|forbidden|access\s+denied|not\s+found|page\s+not\s+found|gone|too\s+many\s+requests|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout))?|(?:page\s+)?not\s+found|access\s+denied|forbidden|service\s+unavailable|internal\s+server\s+error|something\s+went\s+wrong|we\s+(?:couldn['’]t|could\s+not|can['’]t)\s+find\s+(?:that|this)\s+page)[.!]?$/iu;

/**
 * True when `value` (or its leading/trailing title segment) is an HTTP/store
 * error page title ("404", "Page not found | Store", "Store — Error 404").
 */
export function isErrorPageTitle(value: string | null | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  if (ERROR_TITLE_SEGMENT.test(trimmed)) return true;
  const segments = trimmed
    .split(/\s+(?:\||-|–|—|·)\s+|\s*:\s+/u)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length <= 1) return false;
  return (
    ERROR_TITLE_SEGMENT.test(segments[0]!) ||
    ERROR_TITLE_SEGMENT.test(segments.at(-1)!)
  );
}
