import type { BrowserClipInput } from "@cubby/schemas/browser-companion";
import { receiptDigest } from "@cubby/schemas/values/receipt-digest";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";

import { pageConflictCues } from "./ai-receipt-extraction";

/**
 * Names a clip's receipt before any AI call, from the clip alone: the hash the
 * extension sends is never read. Without a printed number two orders for the
 * same things look alike, so the page's address tells them apart. `v3:` marks a
 * recorded fingerprint as current; an unprefixed one is legacy and read again.
 */
export async function receiptFingerprint(
  input: BrowserClipInput,
  orderId: string | null,
  pageKey: string,
): Promise<string> {
  const digest = await receiptDigest(
    input,
    orderId && normalizeOrderKey(orderId),
    [orderId ? null : pageKey, pageConflictCues(input)],
  );
  return `v3:${digest}`;
}
