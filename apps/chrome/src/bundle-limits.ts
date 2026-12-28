import {
  BROWSER_COMMAND_MAX_IMAGES,
  BROWSER_COMMAND_MAX_LINKS,
  BROWSER_COMMAND_MAX_TEXT_CHARS,
} from "@cubby/schemas/values/browser-capture";
import {
  MARKETPLACE_DOMAINS,
  SHARED_COMMERCE_PLATFORM_DOMAINS,
} from "@cubby/schemas/values/browser-domains";
import { PAGE_VIEW_PARAMS } from "@cubby/schemas/values/safe-page-url";

import type { BundleReadMode, compactPageBundle } from "./compact-bundle.ts";
import { isSharedCommercePage, orderLinkDomain } from "./deny-list.ts";

type Limits = Parameters<typeof compactPageBundle>[0];
export const RECIPE_HTML_LIMIT = 60_000;
const sharedPlatformHosts = [
  ...SHARED_COMMERCE_PLATFORM_DOMAINS,
  ...MARKETPLACE_DOMAINS,
];

// The worker and offline replay must apply the same page and storefront limits.
export function bundleLimits(
  mode: BundleReadMode,
  jsonLdSchema: Limits["jsonLdSchema"],
  requestedPage?: string,
  sectionHint?: string | null,
  listingDomain?: string,
): Limits {
  const base = { jsonLdSchema, sharedPlatformHosts };
  if (mode === "context" || mode === "probe")
    return {
      ...base,
      mode,
      text: mode === "probe" ? 4_000 : 600,
      recipeHtml: 0,
    };
  const domain = requestedPage && orderLinkDomain(requestedPage);
  const extended = mode === "investigation";
  return {
    ...base,
    mode,
    text: extended ? BROWSER_COMMAND_MAX_TEXT_CHARS : 12_000,
    ...(extended && {
      imageLimit: BROWSER_COMMAND_MAX_IMAGES,
      linkLimit: BROWSER_COMMAND_MAX_LINKS,
      viewParams: PAGE_VIEW_PARAMS,
    }),
    recipeHtml: RECIPE_HTML_LIMIT,
    ...(sectionHint && { sectionHint }),
    ...(domain && { orderLinkDomain: domain }),
    ...(listingDomain && { listingDomain }),
    // A shared host identifies no store. Bind links to the requested history across redirects.
    ...(requestedPage &&
      !domain &&
      isSharedCommercePage(requestedPage) && { sharedHistory: requestedPage }),
  };
}
