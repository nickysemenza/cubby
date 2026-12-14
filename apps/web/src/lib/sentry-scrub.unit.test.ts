import { describe, expect, it } from "vite-plus/test";

import { scrubSentryEvent, scrubSentrySpan } from "./sentry-scrub";

describe("scrubSentryEvent", () => {
  it.each([
    "http://localhost:3000",
    "http://127.0.0.1:4173",
    "http://127.0.0.2:4173",
    "http://[::1]:4173",
    "https://preview.localhost:4173",
    "http://localhost.:4173",
  ])("labels built local requests as development: %s", (origin) => {
    const event = scrubSentryEvent({
      environment: "production",
      request: { url: `${origin}/products/PRD-TEST?token=secret` },
    });
    expect(event.environment).toBe("development");
    expect(event.request.url).toBe(
      `${origin}/products/:shortcode?token=[REDACTED]`,
    );
  });

  it.each([
    "https://app.example/products/PRD-TEST",
    "https://preview.example.workers.dev/products/PRD-TEST",
    "https://localhost.example/products/PRD-TEST",
    "https://127.0.0.1.example/products/PRD-TEST",
    "/products/PRD-TEST",
    "not an absolute URL",
    undefined,
  ])(
    "preserves the configured environment without local evidence: %s",
    (url) => {
      const event = scrubSentryEvent({
        environment: "production",
        request: { url },
      });
      expect(event.environment).toBe("production");
    },
  );

  it("preserves an explicitly configured test environment on loopback", () => {
    expect(
      scrubSentryEvent({
        environment: "test",
        request: { url: "http://localhost:4173/" },
      }).environment,
    ).toBe("test");
  });

  it("reuses route templates and removes credential query values", () => {
    const event = scrubSentryEvent({
      request: {
        url: "/api/calendar/private-token/private-feed?token=secret&view=month",
        query_string:
          "token=secret&view=month&client_secret=synthetic&access_token=synthetic&page_token=p2",
      },
    });

    expect(event.request.url).toBe(
      "/api/calendar/:token/:feed?token=[REDACTED]&view=month",
    );
    expect(event.request.query_string).toBe(
      "token=[REDACTED]&view=month&client_secret=[REDACTED]&access_token=[REDACTED]&page_token=p2",
    );
  });

  it.each(["/api/import/agent/oauth/callback", "/api/auth/callback/google"])(
    "redacts OAuth code and state on the callback %s",
    (path) => {
      const event = scrubSentryEvent({
        request: {
          url: `https://cubby.example${path}?code=synthetic-code&view=month`,
          query_string: "code=synthetic-code&view=month",
        },
      });

      expect(event.request.url).toContain("?code=[REDACTED]&view=month");
      expect(event.request.query_string).toBe("code=[REDACTED]&view=month");
    },
  );

  it("redacts callback code and state in fragments and structured query_string", () => {
    const url = "https://cubby.example/api/import/agent/oauth/callback";
    const object = scrubSentryEvent({
      request: {
        url: `${url}#code=synthetic-code&state=synthetic-state`,
        query_string: { code: "synthetic-code", state: "synthetic-state" },
      },
    });
    expect(object.request.url).toBe(
      "https://cubby.example/api/import/agent/oauth/callback#code=[REDACTED]&state=[REDACTED]",
    );
    expect(object.request.query_string).toEqual({
      code: "[REDACTED]",
      state: "[REDACTED]",
    });
    const pairs = scrubSentryEvent({
      request: {
        url,
        query_string: [
          ["code", "synthetic-code"],
          ["view", "month"],
        ],
      },
    });
    expect(pairs.request.query_string).toEqual([
      ["code", "[REDACTED]"],
      ["view", "month"],
    ]);
  });

  it("classifies the URL query and query_string together", () => {
    const event = scrubSentryEvent({
      request: {
        url: "/return?code=synthetic-code",
        query_string: { state: "s" },
      },
    });
    expect(event.request.url).toContain("?code=[REDACTED]");
    expect(event.request.query_string).toEqual({ state: "[REDACTED]" });
  });

  it("keeps a code parameter outside an OAuth callback", () => {
    const event = scrubSentryEvent({
      request: {
        url: "https://cubby.example/products/PRD-TEST?code=SAVE10",
        query_string: "code=SAVE10",
      },
    });

    expect(event.request.url).toContain("?code=SAVE10");
    expect(event.request.query_string).toBe("code=SAVE10");
  });

  it("scrubs credentials from exception and event messages", () => {
    const event = scrubSentryEvent({
      message: "client_secret: synthetic-client-secret-123",
      exception: {
        values: [
          {
            value:
              "client_secret: synthetic-client-secret-123 (SQLSTATE 23505)",
          },
        ],
      },
    });
    expect(event.message).toBe("client_secret: [REDACTED]");
    expect(event.exception.values[0]?.value).toBe(
      "client_secret: [REDACTED] (SQLSTATE 23505)",
    );
  });

  it("fails unknown paths closed", () => {
    const event = scrubSentryEvent({
      request: { url: "/future/private-id/private-note" },
    });

    expect(event.request.url).toBe("/:unmatched");
  });

  it("preserves an absolute origin while templating its path", () => {
    const event = scrubSentryEvent({
      request: { url: "https://cubby.example/products/PRD-SECRET" },
    });

    expect(event.request.url).toBe("https://cubby.example/products/:shortcode");
  });
});

describe("scrubSentrySpan", () => {
  it("redacts OAuth code and state in url.full and url.query while keeping ordinary params", () => {
    const span = scrubSentrySpan({
      name: "GET /api/auth/callback/google?code=oauth-secret&state=csrf-secret&tab=items",
      attributes: {
        "url.full":
          "https://cubby.example/api/auth/callback/google?code=oauth-secret&state=csrf-secret&tab=items",
        "url.path": "/api/auth/callback/google",
        "url.query": "code=oauth-secret&state=csrf-secret&tab=items",
      },
    });

    expect(span.name).not.toContain("oauth-secret");
    expect(span.name).not.toContain("csrf-secret");
    expect(span.name).toContain("tab=items");
    expect(span.attributes["url.full"]).toContain("code=[REDACTED]");
    expect(span.attributes["url.full"]).toContain("state=[REDACTED]");
    expect(span.attributes["url.full"]).toContain("tab=items");
    expect(span.attributes["url.query"]).toBe(
      "code=[REDACTED]&state=[REDACTED]&tab=items",
    );
  });

  it("redacts calendar feed credentials from span name, url.full, url.path, and segment name", () => {
    const span = scrubSentrySpan({
      name: "GET /api/calendar/super-secret-feed-token/meals.ics",
      attributes: {
        "url.full":
          "https://cubby.example/api/calendar/super-secret-feed-token/meals.ics?view=week",
        "url.path": "/api/calendar/super-secret-feed-token/meals.ics",
        "sentry.segment.name":
          "GET /api/calendar/super-secret-feed-token/meals.ics",
      },
    });

    expect(span.name).toBe("GET /api/calendar/:token/:feed");
    expect(span.attributes["url.full"]).toBe(
      "https://cubby.example/api/calendar/:token/:feed?view=week",
    );
    expect(span.attributes["url.path"]).toBe("/api/calendar/:token/:feed");
    expect(span.attributes["sentry.segment.name"]).toBe(
      "GET /api/calendar/:token/:feed",
    );
  });
});
