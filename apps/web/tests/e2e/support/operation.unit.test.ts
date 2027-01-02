import type { APIRequestContext, APIResponse } from "@playwright/test";
import { describe, expect, it, vi } from "vite-plus/test";

import { entityApi } from "./entity-api";
import { operationCall } from "./operation";

function createMockRequest({
  origin = "http://localhost:4173",
  responseStatus = 200,
  responseBody,
}: {
  origin?: string;
  responseStatus?: number;
  responseBody: unknown;
}) {
  const response = {
    status: () => responseStatus,
    ok: () => responseStatus >= 200 && responseStatus < 300,
    json: vi.fn(async () => responseBody),
    text: vi.fn(async () => JSON.stringify(responseBody)),
  } as unknown as APIResponse;
  const get = vi.fn(async () => ({
    url: () => `${origin}/api/auth/get-session`,
  }));
  const post = vi.fn(async () => response);
  return {
    request: { get, post } as unknown as APIRequestContext,
    get,
    post,
    response,
  };
}

describe("e2e browser-operation support helpers", () => {
  it("entityApi omits x-cubby-surface, caches Origin, and unwraps ok/error envelopes", async () => {
    const okMock = createMockRequest({
      responseBody: { ok: true, data: { id: "item-1" } },
    });
    const api = entityApi(okMock.request);

    const first = await api.get("product", "item-1");
    expect(okMock.get).toHaveBeenCalledTimes(1);
    expect(okMock.post).toHaveBeenCalledWith(
      "/api/operations/entity.detail",
      expect.objectContaining({
        headers: { Origin: "http://localhost:4173" },
        data: {
          operation: "entity.detail",
          input: { entity: "product", shortcode: "item-1" },
        },
      }),
    );
    expect(first.parsedBody).toEqual({ id: "item-1" });
    expect(await first.json()).toEqual({ id: "item-1" });

    // Reuses cached origin on subsequent calls, and respects explicit header overrides.
    await api.update(
      "product",
      "item-1",
      { name: "Synthetic" },
      { headers: { "X-Custom": "1" } },
    );
    expect(okMock.get).toHaveBeenCalledTimes(1);
    expect(okMock.post).toHaveBeenLastCalledWith(
      "/api/operations/entity.mutate",
      expect.objectContaining({
        headers: { "X-Custom": "1" },
      }),
    );

    const errMock = createMockRequest({
      responseStatus: 400,
      responseBody: { ok: false, error: { reason: "VALIDATION" } },
    });
    const failed = await entityApi(errMock.request).get("product", "item-2");
    expect(failed.parsedBody).toEqual({ reason: "VALIDATION" });
    expect(await failed.json()).toEqual({ reason: "VALIDATION" });
  });

  it("operationCall sends browser surface header and leaves non-OK payloads unwrapped", async () => {
    const okMock = createMockRequest({
      responseBody: { ok: true, data: { replayed: true } },
    });
    const okResult = await operationCall(okMock.request, "search.find", {
      query: "synthetic",
    });
    expect(okMock.post).toHaveBeenCalledWith(
      "/api/operations/search.find",
      expect.objectContaining({
        headers: {
          Origin: "http://localhost:4173",
          "Content-Type": "application/json",
          "x-cubby-surface": "browser",
        },
        data: JSON.stringify({
          operation: "search.find",
          input: { query: "synthetic" },
        }),
      }),
    );
    expect(okResult.ok()).toBe(true);
    expect(okResult.status()).toBe(200);
    expect(okResult.body).toEqual({ replayed: true });
    expect(await okResult.json()).toEqual({ replayed: true });
    expect(await okResult.text()).toBe(JSON.stringify({ replayed: true }));

    const errMock = createMockRequest({
      responseStatus: 400,
      responseBody: { reason: "CONSTRAINT_VIOLATION" },
    });
    const errResult = await operationCall(
      errMock.request,
      "financialTransaction.commitBooking",
      { id: "item-3" },
    );
    expect(errResult.ok()).toBe(false);
    expect(errResult.status()).toBe(400);
    expect(errResult.body).toEqual({ reason: "CONSTRAINT_VIOLATION" });
    expect(await errResult.json()).toEqual({ reason: "CONSTRAINT_VIOLATION" });
  });
});
