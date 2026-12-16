import type { MailCoverageRow } from "@cubby/schemas/mail-coverage";

import {
  broadcastSender,
  distinctWebsiteDomain,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";

export type VendorMailIdentity = {
  website: string | null;
  orderEmailSenders: readonly string[];
};

export const vendorSearchTerms = (vendor: VendorMailIdentity): string[] => {
  return [
    ...new Set(
      [
        distinctWebsiteDomain(vendor.website),
        ...vendor.orderEmailSenders.filter(
          (address) => !broadcastSender(address),
        ),
      ]
        .filter((value): value is string => Boolean(value))
        .map((value) => value.toLowerCase()),
    ),
  ].sort();
};

/**
 * Why a Vendor has no automatic mail search, and which fix unlocks one.
 * Mirrors `vendorSearchTerms`: a website on a shared mail domain, generic
 * senders and senders not attributed to the Vendor never seed a search.
 */
export const vendorSearchGap = (
  vendor: VendorMailIdentity,
  attributed: (address: string) => boolean,
): NonNullable<MailCoverageRow["searchGap"]> => {
  const domain = vendorWebsiteDomain(vendor.website);
  const unattributed = vendor.orderEmailSenders.filter(
    (address) => !broadcastSender(address) && !attributed(address),
  ).length;
  const site = !vendor.website
    ? "no website"
    : !domain
      ? "a website that isn't a web address"
      : !distinctWebsiteDomain(vendor.website)
        ? `a website on ${domain}, which many senders share`
        : null;
  const sender =
    vendor.orderEmailSenders.length === 0
      ? "no order sender"
      : unattributed === 1
        ? "an order sender not yet attributed to it"
        : unattributed > 1
          ? `${unattributed} order senders not yet attributed to it`
          : "only generic order senders";
  const problem = [site, sender].filter(Boolean).join(", ");
  return {
    problem: problem.charAt(0).toUpperCase() + problem.slice(1),
    fix:
      unattributed > 0
        ? "attribute_sender"
        : site
          ? "add_identity"
          : "add_sender",
  };
};
