import { expect, it } from "vite-plus/test";

import { aiGatewayRateLimitDelayMs, wrapAiGatewayError } from "./gateway-error";

it("finds Retry-After on the HTTP 429 inside aggregate and cyclic causes", () => {
  const error = new Error("Synthetic retry failure");
  error.cause = error;
  const limited = wrapAiGatewayError(
    error,
    {
      model: "synthetic",
      provider: "synthetic",
      route: "synthetic",
      feature: "synthetic",
      operation: "synthetic",
    },
    { status: 429, statusText: "", body: "", retryAfter: "13" },
  );
  expect(aiGatewayRateLimitDelayMs(new AggregateError([error, limited]))).toBe(
    13_000,
  );
  const cyclic = new Error("HTTP 429");
  cyclic.cause = cyclic;
  expect(aiGatewayRateLimitDelayMs(cyclic)).toBe(60_000);
});
