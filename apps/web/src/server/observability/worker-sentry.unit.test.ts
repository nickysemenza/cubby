import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { tanstackRouterBrowserTracingIntegration } from "~/lib/sentry-cf-shim";
import { workerSentryOptions } from "~/server/observability/worker-sentry";

describe("workerSentryOptions", () => {
  it("samples Worker traces at 5% regardless of incoming trace headers", () => {
    const options = workerSentryOptions(
      fromPartial<Env>({
        CF_VERSION_METADATA: {
          id: "test-version",
          tag: "test",
          timestamp: "2026-01-01T00:00:00Z",
        },
      }),
    );

    expect(options.tracesSampler).toBeTypeOf("function");
    for (const parentSampled of [true, false]) {
      expect(
        options.tracesSampler?.({
          name: "GET /products",
          attributes: {},
          inheritOrSampleWith: () => (parentSampled ? 1 : 0),
          parentSampled,
        }),
      ).toBe(0.05);
    }
  });

  it("tags events with the handling Worker name and merges extra tags", () => {
    const background = workerSentryOptions(
      fromPartial<Env>({
        CUBBY_WORKER_NAME: "cubby-background",
        CF_VERSION_METADATA: {
          id: "test-version",
          tag: "test",
          timestamp: "2026-01-01T00:00:00Z",
        },
      }),
      { service: "purchase-agent" },
    );
    expect(background.initialScope).toEqual({
      tags: { worker: "cubby-background", service: "purchase-agent" },
    });
  });
});

describe("sentry-cf-shim tracing surface", () => {
  it("reports BrowserTracing as the browser tracing integration name", () => {
    expect(tanstackRouterBrowserTracingIntegration({}).name).toBe(
      "BrowserTracing",
    );
  });
});
