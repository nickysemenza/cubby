/** Plain data and URL checks shared with the unbundled Chrome worker. */
export const retailerKeys = ["amazon"] as const;
export type RetailerIntakeKey = (typeof retailerKeys)[number];

export type RetailerIntakeDefinition = {
  label: string;
  /** Exact hosts whose order pages are read; no wildcard subdomains. */
  hosts: readonly string[];
  /** Chrome optional host permission patterns requested on approval. */
  originPatterns: readonly string[];
  /** Order details paths; list pages, search and product pages never match. */
  orderPathPatterns: readonly RegExp[];
  orderId: RegExp;
  /** Vendor domains that prove a Cubby Vendor is this retailer. */
  vendorDomains: readonly string[];
};

export const RETAILER_INTAKE_RETAILERS = {
  amazon: {
    label: "Amazon",
    hosts: ["www.amazon.com"],
    originPatterns: ["https://www.amazon.com/*"],
    orderPathPatterns: [
      /^\/uff\/your-account\/order-details\/?$/u,
      /^\/fopo\/order-details\/?$/u,
      /^\/gp\/your-account\/order-details\/?$/u,
      /^\/your-orders\/order-details\/?$/u,
      /^\/gp\/css\/summary\/edit\.html$/u,
    ],
    orderId: /^\d{3}-\d{7}-\d{7}$/u,
    vendorDomains: ["amazon.com"],
  },
} as const satisfies Record<RetailerIntakeKey, RetailerIntakeDefinition>;

/** True only for an https order details page of the retailer. */
export function isRetailerOrderPage(
  retailer: RetailerIntakeKey,
  rawUrl: string,
): boolean {
  const definition: RetailerIntakeDefinition =
    RETAILER_INTAKE_RETAILERS[retailer];
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    !url.port &&
    url.username === "" &&
    url.password === "" &&
    definition.hosts.includes(url.hostname) &&
    definition.orderPathPatterns.some((pattern) => pattern.test(url.pathname))
  );
}
