export const SHOP_RESOURCE = "https://mcp.shop.com";
export const SHOP_ISSUER = "https://accounts.shop.app";
export const SHOP_SCOPE = "personal_agent";
export const DEVICE_CLIENT = "5c733ab2-1903-400a-891e-7ba20c09e2a3";

export function retryAfterMs(header: string | null, now: number) {
  if (header !== null && /^\d+$/u.test(header))
    return Math.max(1000, Number(header) * 1000);
  const date = Date.parse(header ?? "");
  return Number.isFinite(date) ? Math.max(1000, date - now) : 60_000;
}
