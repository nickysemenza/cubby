import type { ExternalIdInput } from "@cubby/schemas/external-id";
import {
  MARKETPLACE_DOMAINS,
  SHARED_COMMERCE_PLATFORM_DOMAINS,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";

import { validateExternalHttpUrl } from "~/server/external-fetch";

type ListingIdentifier = Pick<
  ExternalIdInput,
  "source" | "kind" | "externalId"
>;

/** Authority read locally by the host. Receipt text and codes stay local. */
export type PublicProductListingBinding = {
  productId: string;
  url: string | null;
  host: string;
  lineName: string | null;
  sku: string | null;
  issuer: string | null;
  identifier: ListingIdentifier | null;
};

const privatePath =
  /(?:^|\/)(?:accounts?|carts?|checkouts?|customers?|orders?|receipts?|invoices?|sessions?|tokens?|my-account)(?:[/_.-]|$)/iu;
const sharedHosts = new Set<string>([
  ...SHARED_COMMERCE_PLATFORM_DOMAINS,
  ...MARKETPLACE_DOMAINS,
]);

/** Only exact store hosts (with or without www) and public product addresses. */
export function publicProductListingUrl(raw: string): URL | null {
  const verified = verifiedPageUrl(raw);
  if (!verified) return null;
  try {
    const url = validateExternalHttpUrl(verified);
    const host = normalizeBrowserDomain(url.hostname);
    if (
      !host ||
      sharedHosts.has(host) ||
      url.pathname === "/" ||
      url.pathname.includes("%") ||
      privatePath.test(url.pathname) ||
      (url.search && !/^\?variant=\d{1,20}$/u.test(url.search))
    )
      return null;
    return url;
  } catch {
    return null;
  }
}
