import { z } from "zod";

export const shopOrderSource = z.enum(["shopify", "email", "shipment"]);
export const shopRateLimitSource = z.enum([
  "http_429",
  "upstream_tool",
  "local_gate",
]);
