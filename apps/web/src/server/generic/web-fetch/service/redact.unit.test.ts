import { describe, expect, it } from "vite-plus/test";

import { cleanContentType } from "./redact";

// Failure mode: an upstream-controlled Content-Type smuggles a credential into a trace.
describe("cleanContentType", () => {
  it("keeps an allowlisted MIME type without its parameters", () => {
    expect(cleanContentType("Application/JSON; charset=utf-8")).toBe(
      "application/json",
    );
    expect(cleanContentType("application/problem+json")).toBe(
      "application/problem+json",
    );
    expect(cleanContentType("image/svg+xml")).toBe("image/svg+xml");
  });

  it("drops any MIME type outside the allowlist", () => {
    expect(
      cleanContentType("application/x-synthetic-zq7Lk2Vw9Xr4Tn8Pb5Hc3Md6"),
    ).toBeNull();
    expect(cleanContentType("text/csv")).toBeNull();
    expect(cleanContentType("not a mime type")).toBeNull();
    expect(cleanContentType(null)).toBeNull();
  });
});
