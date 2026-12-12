import {
  RETAILER_INTAKE_RETAILERS,
  isRetailerOrderPage,
  retailerKeys,
  type RetailerIntakeKey,
  type RetailerIntakeDefinition,
} from "@cubby/schemas/retailer-registry";

export type RetailerKey = RetailerIntakeKey;
export type Retailer = RetailerIntakeDefinition & { key: RetailerKey };
export const RETAILERS: readonly Retailer[] = retailerKeys.map((key) => ({
  key,
  ...RETAILER_INTAKE_RETAILERS[key],
}));

export function retailerForOrderPage(rawUrl: string): Retailer | null {
  if (!URL.canParse(rawUrl)) return null;
  const url = new URL(rawUrl);
  url.pathname = url.pathname.replace(/\/ref=[^/]*\/?$/u, "");
  return (
    RETAILERS.find(({ key }) => isRetailerOrderPage(key, url.href)) ?? null
  );
}

export const retailerByKey = (key: RetailerKey): Retailer =>
  RETAILERS.find((retailer) => retailer.key === key)!;

export function orderNumber(url: string) {
  const retailer = retailerForOrderPage(url);
  if (!retailer) return "";
  const [value, ...extra] = new URL(url).searchParams.getAll("orderID");
  return value && !extra.length && retailer.orderId.test(value) ? value : "";
}
