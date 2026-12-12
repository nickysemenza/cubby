/**
 * The extension's copy of `RETAILER_INTAKE_RETAILERS` in
 * `packages/schemas/src/retailer-intake.ts`; the package test fails when the
 * two disagree. Every retailer starts off: its host access is requested only
 * when the member approves it in the options page.
 */
export type RetailerKey = "amazon";

export type Retailer = {
  key: RetailerKey;
  label: string;
  hosts: readonly string[];
  originPatterns: readonly string[];
  orderPathPatterns: readonly RegExp[];
};

export const RETAILERS: readonly Retailer[] = [
  {
    key: "amazon",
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
  },
];

/** The retailer whose order details page this is, or null for any other page. */
export function retailerForOrderPage(rawUrl: string): Retailer | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password)
    return null;
  return (
    RETAILERS.find(
      (retailer) =>
        retailer.hosts.includes(url.hostname) &&
        retailer.orderPathPatterns.some((pattern) =>
          pattern.test(url.pathname),
        ),
    ) ?? null
  );
}

export const retailerByKey = (key: RetailerKey): Retailer =>
  RETAILERS.find((retailer) => retailer.key === key)!;

export function orderNumber(url: string) {
  if (!retailerForOrderPage(url)) return "";
  const [value, ...extra] = new URL(url).searchParams.getAll("orderID");
  return value && !extra.length && /^\d{3}-\d{7}-\d{7}$/u.test(value)
    ? value
    : "";
}
