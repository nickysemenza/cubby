import type { BrowserContextInput } from "../browser-companion";

/**
 * What Capture asks about a store's billing history. Its own test expects
 * exactly this, and the server's test must offer the charges for it.
 */
export const billingLookup = {
  url: "https://store.example/billing",
  title: "Billing",
  match: "exact",
} satisfies BrowserContextInput;
