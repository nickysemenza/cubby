import type {
  BrowserCommandObservation,
  SavedPageRunInput,
} from "@cubby/schemas/browser-repair";
import { REPAIR_CONTEXT_MAX_BYTES } from "@cubby/schemas/purchase-agent-services";

import { isChargeList } from "./billing-row";
import { documentOrder } from "./order-finding";
import { bare, type KeptPage, unattendedPage } from "./unattended-repair";

/** Room for the rest of the first context read, which carries the page. */
const PAGE_MAX_BYTES = REPAIR_CONTEXT_MAX_BYTES - 32 * 1024;

const refuse = (errorCode: string, errorMessage: string): KeptPage => ({
  page: null,
  errorCode,
  errorMessage,
});

/**
 * What a Run keeps of a page its member's browser saved, or why it cannot work
 * from it. A billing page keeps its lists of charges alone. An order page that
 * Capture saved by itself has to be one order's own, and keeps what an
 * unattended Run would.
 */
export function keptSavedPage(
  page: BrowserCommandObservation,
  address: string,
  { page: kind, authority }: Pick<SavedPageRunInput, "page" | "authority">,
): KeptPage {
  if (page.challenge.detected)
    return refuse("challenge", "The store asked for a sign-in or a check.");
  if (page.incomplete)
    return refuse("unusable", "The page had not finished loading.");
  let kept: KeptPage = { page };
  if (kind === "billing") {
    const tables = page.tables
      .filter(isChargeList)
      .map(({ caption, rows }) => ({ ...(caption && { caption }), rows }));
    if (!tables.length)
      return refuse("other_page", "The page has no list of charges.");
    kept = {
      page: {
        ...bare(page, address),
        kind: "page",
        tables,
        truncated: page.truncated,
      },
    };
  } else if (authority === "passive")
    kept = unattendedPage(page, address, documentOrder(page)?.key ?? "");
  else if (!page.text.trim() && !page.tables.length)
    return refuse("unusable", "The page is empty.");
  if (
    kept.page &&
    new TextEncoder().encode(JSON.stringify(kept.page)).byteLength >
      PAGE_MAX_BYTES
  )
    return refuse("too_large", "The page is too large to hand over whole.");
  return kept;
}
