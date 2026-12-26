import { describe, expect, it } from "vite-plus/test";

import { heldSentence } from "./held-sentence";

describe("heldSentence", () => {
  it.each<[string[], RegExp]>([
    [["sum_mismatch", "uncorroborated"], /amounts .* don't add up/u],
    [["payment_mismatch", "page_conflict_cue"], /amounts .* don't add up/u],
    [["ambiguous_tender", "card"], /couldn't confirm how/u],
    [["uncorroborated", "page_conflict_cue"], /mentions a refund/u],
    [["ambiguous_tender", "refund_present"], /mentions a refund/u],
    [["order_status_ordercancelled"], /mentions a refund/u],
    [["sum_mismatch", "stored_value"], /with a gift card or points/u],
    [["ambiguous_tender", "points", "card"], /with a gift card or points/u],
    [["Held because its itemization was undone."], /items were undone/u],
    [["sum_mismatch", "stored_value", "recorded"], /nothing to do/u],
    [["refund_present", "recorded"], /mentions a refund/u],
    [["existing_browser_hold", "recorded"], /wasn't sure/u],
    [["missing_order_number"], /shows no order number/u],
    [["sum_mismatch", "missing_order_number"], /amounts .* don't add up/u],
    [["items_removed"], /items were removed or moved/u],
    [["unreadable"], /No order could be read/u],
    [["identity_mismatch"], /wasn't sure/u],
    [["synthetic_new_code"], /wasn't sure/u],
    [[], /wasn't sure/u],
  ])("words %j", (facts, sentence) => {
    const text = heldSentence(facts);
    expect(text).toMatch(sentence);
    expect(text).not.toMatch(/_/u);
  });
});
