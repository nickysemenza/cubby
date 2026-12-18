import { z } from "zod";

/** Stored sourceExternalKey prefixes needed to replay historical observations. */
export const retailerIntakeKey = z.enum(["amazon"]);

/** The hosts a Vendor's recorded website and browser domains name. */
function vendorHosts(vendor: {
  website: string | null;
  browserDomains: readonly string[] | null;
}): string[] {
  return [
    ...(vendor.browserDomains ?? []),
    ...(vendor.website ? [vendor.website] : []),
  ].flatMap((value) => {
    let url: URL;
    try {
      url = new URL(value.includes("://") ? value : `https://${value}`);
    } catch {
      return [];
    }
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? [url.hostname]
      : [];
  });
}

/** Whether `host` is `domain` or one of its subdomains. */
const hostMatchesDomain = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

/** Whether a Vendor's recorded domains name `domain` (or a subdomain of it). */
export function vendorHasDomain(
  vendor: { website: string | null; browserDomains: readonly string[] | null },
  domain: string,
): boolean {
  return vendorHosts(vendor).some((host) => hostMatchesDomain(host, domain));
}
