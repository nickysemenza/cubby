import { describe, expect, it } from "vite-plus/test";

import {
  scrubCredentialValues,
  scrubErrorMessage,
} from "./scrub-error-message";

const scrub = scrubCredentialValues;

describe("scrubCredentialValues", () => {
  it("scrubs credential labels inside escaped JSON messages and encoded keys", () => {
    const message = JSON.stringify({
      code: "UPSTREAM_ERROR",
      message: 'failure: {"password":"synthetic-secret"}',
    });
    expect(scrubErrorMessage(message)).not.toContain("synthetic-secret");
    const nested = JSON.stringify({ message: JSON.stringify({ message }) });
    expect(scrubErrorMessage(nested)).not.toContain("synthetic-secret");
    expect(
      scrubErrorMessage('{"pass\\u0077ord":"synthetic-secret"}'),
    ).not.toContain("synthetic-secret");
    const ordinary = '{ "message": "Synthetic failure", "status": 503 }';
    expect(scrubErrorMessage(ordinary)).toBe(ordinary);
    const escapedQuote = JSON.stringify({
      password: 'prefix"synthetic-secret',
    });
    expect(JSON.parse(scrubErrorMessage(escapedQuote))).toEqual({
      password: "[REDACTED]",
    });
    expect(scrubErrorMessage(`failure: ${escapedQuote}`)).not.toContain(
      "synthetic-secret",
    );
    expect(
      scrubErrorMessage(
        JSON.stringify({ message: `failure: ${escapedQuote}` }),
      ),
    ).not.toContain("synthetic-secret");
  });
  it("preserves diagnostic tails beyond 2000 characters while scrubbing credentials", () => {
    const prefix = "x".repeat(4000);
    expect(
      scrubErrorMessage(`${prefix} password=synthetic-secret SQLSTATE 53300`),
    ).toBe(`${prefix} password=[REDACTED] SQLSTATE 53300`);
  });

  it("redacts token-shaped header and scheme values", () => {
    expect(scrub("Authorization: Bearer synthetic-bearer-0000")).toBe(
      "Authorization: [REDACTED]",
    );
    expect(scrub('{"authorization":"Basic c3ludGhldGljOmZpeHR1cmU="}')).toBe(
      '{"authorization":"[REDACTED]"}',
    );
    expect(scrub("Cookie: session=synthetic-cookie-value")).toBe(
      "Cookie: [REDACTED]",
    );
    expect(scrub("upstream said Bearer synthetic-bearer-0000")).toBe(
      "upstream said Bearer [REDACTED]",
    );
    expect(scrub("Basic c3ludGhldGljOmZpeHR1cmU=")).toBe("Basic [REDACTED]");
  });

  it("redacts short credentials that prose cannot be confused with", () => {
    expect(scrub("Authorization: Basic dXNlcjpwYXNz")).toBe(
      "Authorization: [REDACTED]",
    );
    expect(scrub("upstream said Basic dXNlcjpwYXNz")).toBe(
      "upstream said Basic [REDACTED]",
    );
    expect(scrub("Authorization: ApiKey abc-1234")).toBe(
      "Authorization: [REDACTED]",
    );
    expect(scrub("body: bearer abcdef0123456789abcdef")).toBe(
      "body: bearer [REDACTED]",
    );
    expect(scrub("password: hunter")).toBe("password: [REDACTED]");
  });

  it("stops query and labelled values at JSON and HTML delimiters", () => {
    expect(
      scrub(
        '{"src":"https://shop.invalid/a.js?key=synthetic-key","name":"Synthetic Market"}',
      ),
    ).toBe(
      '{"src":"https://shop.invalid/a.js?key=[REDACTED]","name":"Synthetic Market"}',
    );
    expect(scrub("<a href='https://x.invalid/?token=abc123'>Order</a>")).toBe(
      "<a href='https://x.invalid/?token=[REDACTED]'>Order</a>",
    );
    expect(scrub('password=synthetic-pass"tail')).toBe(
      'password=[REDACTED]"tail',
    );
  });

  it("keeps pagination tokens and redacts secret query parameters", () => {
    const pages =
      "https://api.invalid/orders?page_token=p2&next_token=n3&continuation-token=c4&pageToken=p5&next_page_token=p6";
    expect(scrub(pages)).toBe(pages);
    expect(scrub("https://api.invalid/?access_token=synthetic&page=2")).toBe(
      "https://api.invalid/?access_token=[REDACTED]&page=2",
    );
  });

  it("redacts code and state only in an OAuth callback context", () => {
    expect(
      scrub(
        "GET https://x.invalid/api/import/agent/oauth/callback?code=synthetic-code failed",
      ),
    ).toBe(
      "GET https://x.invalid/api/import/agent/oauth/callback?code=[REDACTED] failed",
    );
    for (const url of [
      "/api/import/agent/oauth/callback#code=synthetic-code&state=synthetic-state",
      "/api/import/agent/oauth/callback/.?code=synthetic-code",
      "/api/import/agent/oauth/callback/%2e?code=synthetic-code",
      "/api/import/agent/oauth/callback/sub/..?code=synthetic-code",
      "/api/auth/callback/google?return=/search?q=a#code=synthetic-code",
      `/api/auth/callback/google?${"x=1&".repeat(80)}#code=synthetic-code`,
    ])
      expect(scrub(url)).not.toMatch(/synthetic-(?:code|state)/u);
    for (const query of [
      "code=synthetic-code&state=synthetic-state",
      "state=synthetic-state&iss=x.invalid",
      "error=access_denied&state=synthetic-state",
      "state=synthetic-state&code_challenge=c",
      "CoDe=synthetic-code&StAtE=synthetic-state",
      "code=synthetic-code&amp;state=synthetic-state",
    ])
      expect(scrub(`/return?${query}`)).not.toMatch(
        /synthetic-(?:code|state)/u,
      );
    for (const ordinary of [
      "https://shop.invalid/cart?code=SAVE10&page=2",
      "/products?code=SAVE10&scope=household",
      "/products?error=invalid_coupon&code=SAVE10",
      "/products#code=javascript&state=expanded",
      "/products?code=SAVE10#state=expanded",
      "/places?state=CA",
      "/docs#section-2",
      "why?token",
    ])
      expect(scrub(ordinary)).toBe(ordinary);
  });

  it("keeps slugs and SKUs while redacting vendor-prefixed keys", () => {
    for (const text of [
      "sk-ultrawide-monitor-27in-2026",
      "AKIA0000000000000000-extra",
    ])
      expect(scrub(text)).toBe(text);
    expect(scrub("key sk-syntheticfixturekey000000000 rejected")).toBe(
      "key [REDACTED] rejected",
    );
    expect(scrub("key sk-ant-synthetic-fixture-key-0000 rejected")).toBe(
      "key [REDACTED] rejected",
    );
    expect(scrub("id AKIA0000000000000000 denied")).toBe(
      "id [REDACTED] denied",
    );
  });

  it("redacts api-key headers, client secrets, and camelCase token labels", () => {
    expect(scrub("x-api-key: synthetic-api-key-0000")).toBe(
      "x-api-key: [REDACTED]",
    );
    expect(scrub("Api-Key: synthetic-api-key-0000")).toBe(
      "Api-Key: [REDACTED]",
    );
    expect(scrub("client_secret: synthetic-client-secret-0000")).toBe(
      "client_secret: [REDACTED]",
    );
    expect(scrub('{"client_secret":"synthetic"}')).toBe(
      '{"client_secret":"[REDACTED]"}',
    );
    expect(scrub("X-API-Key: abcdefghijklmnopqrstuvwxyz")).toBe(
      "X-API-Key: [REDACTED]",
    );
    expect(scrub("client-secret: alphabeticonly")).toBe(
      "client-secret: [REDACTED]",
    );
    expect(scrub("Secret: password: alphabeticonly")).toBe(
      "Secret: password: [REDACTED]",
    );
    expect(scrub("x-api-key:\nSQLSTATE 23505")).toBe(
      "x-api-key:\nSQLSTATE 23505",
    );
    expect(
      JSON.parse(
        scrubErrorMessage(
          JSON.stringify({
            accessToken: "synthetic-access",
            refreshToken: "synthetic-refresh",
            clientSecret: "synthetic-secret",
            status: "invalid_grant",
          }),
        ),
      ),
    ).toEqual({
      accessToken: "[REDACTED]",
      refreshToken: "[REDACTED]",
      clientSecret: "[REDACTED]",
      status: "invalid_grant",
    });
  });

  it("keeps SQL placeholders but redacts labelled literals", () => {
    const sql = "select * from session where token = $1 and secret=$2";
    expect(scrub(sql)).toBe(sql);
    for (const statement of [
      "UPDATE service SET client_secret = NULL WHERE id = $1",
      'INSERT ... ON CONFLICT DO UPDATE SET "clientSecret" = "excluded"."clientSecret"',
    ])
      expect(scrub(statement)).toBe(statement);
    expect(scrub('client_secret: "synthetic-client-123".')).toBe(
      'client_secret: "[REDACTED]".',
    );
    expect(scrub("password: false")).toBe("password: [REDACTED]");
    expect(scrub("client_secret=excluded.syntheticvalue")).toBe(
      "client_secret=[REDACTED]",
    );
    expect(scrub("token = synthetic-literal-1")).toBe("token = [REDACTED]");
    expect(scrub('{"apiKey":"synthetic-key"}')).toBe('{"apiKey":"[REDACTED]"}');
  });

  // A quadratic pattern took seconds on this input; the bound leaves headroom for loaded CI runners.
  it("redacts in linear time on long hyphen and whitespace runs", () => {
    expect(scrub("postgres://user:synthetic@db.invalid/x")).toBe(
      "postgres://[REDACTED]@db.invalid/x",
    );
    const run = "-".repeat(40_000);
    const spaces = `x-api-key:${" ".repeat(40_000)}!`;
    const started = performance.now();
    expect(scrub(run)).toBe(run);
    expect(scrub(spaces)).toBe(spaces.replace(/!$/u, "[REDACTED]"));
    expect(performance.now() - started).toBeLessThan(500);
  });
});
