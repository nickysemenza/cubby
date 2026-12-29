import { describe, expect, it } from "vite-plus/test";

import { shouldSuppressBetterAuthLog } from "./auth";

describe("shouldSuppressBetterAuthLog", () => {
  it.each([
    "[better-auth] Warning: the current secret (version 1) should be at least 32 characters long for adequate security.",
    "[better-auth] Warning: the current secret appears low-entropy. Use a randomly generated secret for production.",
    "[better-auth] Warning: your BETTER_AUTH_SECRET appears low-entropy. Use a randomly generated secret for production.",
  ])("reports a weak secret: %s", (message) => {
    expect(shouldSuppressBetterAuthLog("warn", message, [])).toBe(false);
  });

  it.each([
    "[better-auth] Base URL is not set. Set the baseURL option or BETTER_AUTH_URL env, or use a dynamic baseURL with allowedHosts for multi-host setups. Without it the origin is derived from the incoming request, and callbacks and redirects may not work correctly.",
  ])("suppresses known startup warning: %s", (message) => {
    expect(shouldSuppressBetterAuthLog("warn", message, [])).toBe(true);
  });

  it("does not suppress unrelated warnings or error-level messages with the same prefix", () => {
    expect(
      shouldSuppressBetterAuthLog(
        "warn",
        "[better-auth] Rate limiting could not determine a client IP",
        [],
      ),
    ).toBe(false);
    expect(
      shouldSuppressBetterAuthLog(
        "error",
        "[better-auth] Base URL is not set.",
        [],
      ),
    ).toBe(false);
  });

  it("suppresses only the missing request-scoped DB OAuth resource seed retry error", () => {
    const message =
      "oauth-provider: could not seed `resources` at startup; retrying on first resource access.";
    expect(
      shouldSuppressBetterAuthLog("error", message, [
        new Error(
          "No database instance available. On CF Workers, wrap the handler with withRequestDb().",
        ),
      ]),
    ).toBe(true);
    expect(
      shouldSuppressBetterAuthLog("error", message, [
        new Error("connection refused"),
      ]),
    ).toBe(false);
  });
});
