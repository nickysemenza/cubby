import {
  CHAT_CLASSIFIER_MODEL,
  CHAT_PROVIDERS,
  DECISION_MODEL,
  FAST_MODEL,
  INCLUDED_DECISION_MODEL,
  QUALITY_MODEL,
} from "@cubby/schemas/values/ai/models";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveReplayBudget } from "./live-replay-budget";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import liveGateway, { isEvaluationFundingRefused } from "./live-gateway";

// Failure modes: the agent keeps its pinned model; the swap drops other
// request or reasoning settings; the web peer (no swap configured) or a
// non-Responses route is rewritten; the usage report cannot show which wire
// model actually answered; the caller's feature and operation are replaced,
// or its diagnostics or claimed environment reach the gateway; a Workers AI
// call takes the provider route that duplicates it into `default`.
const env = {
  ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  GATEWAY_TOKEN: "synthetic-token",
  GATEWAY_ENVIRONMENT: "ci" as const,
};
const GATEWAY_BASE_URL = `https://gateway.ai.cloudflare.com/v1/${env.ACCOUNT_ID}/cubby`;
const agentEnv = {
  ...env,
  RESPONSES_MODEL: FAST_MODEL,
  RESPONSES_EFFORT: "high",
};
const responsesBody = {
  model: QUALITY_MODEL,
  input: [{ role: "user", content: "synthetic" }],
  reasoning: { effort: "medium", summary: "auto" },
  stream: true,
};

const upstream = vi.fn<typeof fetch>();
beforeEach(async () => {
  await liveGateway.fetch(new Request("https://model.test/reset"), env);
});

const actualFetch = globalThis.fetch;
const books: {
  book: Awaited<ReturnType<typeof liveReplayBudget>>;
  directory: string;
}[] = [];
type Receipt = {
  gatewayLogId: string;
  model: string;
  status: string;
  standardCost: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
};
async function guardedPeer(options: { paid?: boolean; held?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "synthetic-replay-"));
  const ledger = join(directory, "ledger.json");
  const catalog = join(directory, "catalog.json");
  // Synthetic prices yield a $0.60 full-window reservation, not live rates.
  await writeFile(
    catalog,
    JSON.stringify({
      openai: {
        id: "openai",
        env: [],
        npm: "",
        name: "Synthetic OpenAI",
        doc: "",
        models: {
          [FAST_MODEL]: {
            id: FAST_MODEL,
            name: "Synthetic Luna",
            description: "",
            attachment: false,
            reasoning: false,
            tool_call: true,
            release_date: "2026-01",
            last_updated: "2026-01",
            modalities: { input: ["text"], output: ["text"] },
            open_weights: false,
            limit: { context: 1_000_000, output: 100_000 },
            cost: { input: 0.5, output: 1, cache_read: 0.05, cache_write: 0.5 },
          },
          [CHAT_CLASSIFIER_MODEL]: {
            id: CHAT_CLASSIFIER_MODEL,
            name: "Synthetic Luna Classifier",
            description: "",
            attachment: false,
            reasoning: false,
            tool_call: false,
            release_date: "2026-01",
            last_updated: "2026-01",
            modalities: { input: ["text"], output: ["text"] },
            open_weights: false,
            limit: { context: 100_000, output: 0 },
            cost: { input: 0.5, output: 0 },
          },
        },
      },
      google: {
        id: "google",
        env: [],
        npm: "",
        name: "Synthetic Google",
        doc: "",
        models: {
          [INCLUDED_DECISION_MODEL]: {
            id: INCLUDED_DECISION_MODEL,
            name: "Synthetic Gemini Decision",
            description: "",
            attachment: false,
            reasoning: false,
            tool_call: false,
            release_date: "2026-01",
            last_updated: "2026-01",
            modalities: { input: ["text"], output: ["text"] },
            open_weights: false,
            limit: { context: 100_000, output: 0 },
            cost: { input: 0.1, output: 0 },
          },
        },
      },
    }),
  );
  await writeFile(
    ledger,
    JSON.stringify({
      limitUsd: 1,
      accountedUsd: 0,
      outstandingUsd: options.held ?? 0,
      stopped: Boolean(options.held),
      ...(options.held && { stopReason: "missing_receipts" }),
      reservations: options.held
        ? [
            {
              id: "synthetic-held",
              model: FAST_MODEL,
              maxCostUsd: options.held,
              refused: true,
            },
          ]
        : [],
    }),
  );
  vi.stubEnv("MAIL_REPLAY_BUDGET_FILE", ledger);
  vi.stubEnv("MAIL_REPLAY_PRICING_FILE", catalog);
  if (options.held) vi.stubEnv("MAIL_REPLAY_CARRY_RESERVATIONS", "1");
  const book = await liveReplayBudget({
    receiptWaitMs: 20,
    finalReceiptWaitMs: 20,
  });
  books.push({ book, directory });
  let rows: Receipt[] = [];
  let afterRead: (() => void) | undefined;
  const read = async () => {
    const snapshot = [...rows];
    const effect = afterRead;
    afterRead = undefined;
    effect?.();
    return snapshot;
  };
  const vars = book.begin(read);
  vi.stubGlobal("fetch", upstream);
  upstream.mockImplementation(async (url, init) =>
    String(url).startsWith("http://127.0.0.1:")
      ? actualFetch(url, init)
      : new Response("synthetic stream"),
  );
  const gatewayEnv = { ...env, ...vars.agent };
  const send = () =>
    liveGateway.fetch(
      new Request("https://model.test/openai/responses", {
        method: "POST",
        headers: {
          "cf-aig-byok-alias": "subscriber-credit",
          "cf-aig-no-wholesale": "true",
        },
        body: JSON.stringify({ model: FAST_MODEL }),
      }),
      gatewayEnv,
    );
  const record = (
    response: Response,
    status = "succeeded",
    override: Partial<Receipt> = {},
  ) => {
    const id = response.headers.get("cf-aig-log-id");
    if (!id) throw new Error("Synthetic physical receipt missing");
    rows.push({
      gatewayLogId: id,
      model: FAST_MODEL,
      status,
      standardCost: status === "succeeded" ? 0.01 : null,
      inputTokens: status === "succeeded" ? 1 : null,
      outputTokens: status === "succeeded" ? 1 : null,
      cacheReadTokens: status === "succeeded" ? 0 : null,
      cacheWriteTokens: status === "succeeded" ? 0 : null,
      ...override,
    });
  };
  return {
    book,
    gatewayEnv,
    send,
    record,
    recordOnNextRead: (response: Response, status: string) => {
      afterRead = () => record(response, status);
    },
    ledger: async () => JSON.parse(await readFile(ledger, "utf8")),
    nextCase: () => {
      rows = [];
      return book.begin(read);
    },
  };
}

// The actual host admission server owns concurrency, receipt reconciliation
// and cumulative accounting; only the external provider is replaced here.
it("shares reservations across peers and cases and releases only matched stored receipts", async () => {
  const peer = await guardedPeer();
  const responses = await Promise.all([peer.send(), peer.send()]);
  expect(
    responses.map((response) => response.status).sort((a, b) => a - b),
  ).toEqual([200, 429]);
  const first = responses.find((response) => response.status === 200);
  if (!first) throw new Error("First physical call was not admitted");
  peer.record(first);
  const second = await peer.send();
  expect(second.status).toBe(200);
  peer.recordOnNextRead(second, "succeeded");
  await peer.book.finish();
  expect(await peer.ledger()).toMatchObject({
    accountedUsd: 0.02,
    outstandingUsd: 0,
    stopped: false,
    reservations: [],
  });
  // Finalization closes physical admission until the next case is bound.
  expect((await peer.send()).status).toBe(403);
  peer.nextCase();
  const third = await peer.send();
  peer.record(third);
  await peer.book.finish();
  expect(await peer.ledger()).toMatchObject({
    accountedUsd: 0.03,
    outstandingUsd: 0,
  });
  expect(
    (
      await liveGateway.fetch(
        new Request("https://model.test/reset"),
        peer.gatewayEnv,
      )
    ).status,
  ).toBe(409);
});

it("never transmits paid frontier calls under the replay guard", async () => {
  vi.stubGlobal("fetch", upstream);
  const response = await liveGateway.fetch(
    new Request("https://model.test/openai/responses", {
      method: "POST",
      headers: { "x-cubby-inference-funding": "paid" },
      body: JSON.stringify({ model: FAST_MODEL }),
    }),
    { ...env, EVAL_BUDGET_URL: "http://127.0.0.1:9/synthetic" },
  );
  expect(response.status).toBe(403);
  expect(await isEvaluationFundingRefused(response)).toBe(true);
  expect(upstream).not.toHaveBeenCalled();

  const mismatched = await liveGateway.fetch(
    new Request("https://model.test/anthropic/v1/messages", {
      method: "POST",
      headers: {
        "x-cubby-inference-funding": "google_credit",
        "cf-aig-byok-alias": "subscriber-credit",
        "cf-aig-no-wholesale": "true",
      },
      body: JSON.stringify({ model: CHAT_PROVIDERS.anthropic.models.standard }),
    }),
    { ...env, EVAL_BUDGET_URL: "http://127.0.0.1:9/synthetic" },
  );
  expect(mismatched.status).toBe(403);
  expect(await isEvaluationFundingRefused(mismatched)).toBe(true);
  expect(upstream).not.toHaveBeenCalled();
});

it.each([
  ["anthropic", "subscriber_credit"],
  ["google-ai-studio", "google_credit"],
] as const)(
  "forwards only matching %s included-credit requests when CREDIT_ONLY_ROUTE is set",
  async (route, funding) => {
    vi.stubGlobal("fetch", upstream);
    upstream.mockResolvedValue(new Response(null, { status: 429 }));
    const creditEnv = { ...env, CREDIT_ONLY_ROUTE: route };
    const makeRequest = (
      override: {
        url?: string;
        method?: string;
        headers?: Record<string, string | undefined>;
      } = {},
    ) => {
      const headers = new Headers({
        "x-cubby-inference-funding": funding,
        "cf-aig-byok-alias": "subscriber-credit",
        "cf-aig-no-wholesale": "true",
        "cf-aig-collect-log-payload": "true",
      });
      for (const [name, value] of Object.entries(override.headers ?? {})) {
        if (value === undefined) headers.delete(name);
        else headers.set(name, value);
      }
      return new Request(
        override.url ?? `https://gateway.example/${route}/test`,
        {
          method: override.method ?? "POST",
          headers,
        },
      );
    };
    const otherFunding =
      funding === "subscriber_credit" ? "google_credit" : "subscriber_credit";
    const rejected = [
      await liveGateway.fetch(
        makeRequest({ url: "https://gateway.example/reset" }),
        creditEnv,
      ),
      await liveGateway.fetch(
        makeRequest({ url: "https://gateway.example/usage" }),
        creditEnv,
      ),
      await liveGateway.fetch(makeRequest(), {
        ...creditEnv,
        CREDIT_ONLY_ROUTE: "openai",
      }),
      await liveGateway.fetch(makeRequest(), {
        ...creditEnv,
        CREDIT_ONLY_ROUTE: "",
      }),
      await liveGateway.fetch(
        makeRequest({ url: `https://gateway.example/${route}` }),
        creditEnv,
      ),
      await liveGateway.fetch(makeRequest({ method: "GET" }), creditEnv),
      await liveGateway.fetch(
        makeRequest({ headers: { "x-cubby-inference-funding": "paid" } }),
        { ...creditEnv, EVAL_BUDGET_URL: "http://127.0.0.1:9/synthetic" },
      ),
      await liveGateway.fetch(
        makeRequest({
          url: "https://gateway.example/openai/responses",
          headers: { "x-cubby-inference-funding": "paid" },
        }),
        { ...creditEnv, EVAL_BUDGET_URL: "http://127.0.0.1:9/synthetic" },
      ),
      await liveGateway.fetch(
        makeRequest({ headers: { "x-cubby-inference-funding": undefined } }),
        creditEnv,
      ),
      await liveGateway.fetch(
        makeRequest({ headers: { "x-cubby-inference-funding": otherFunding } }),
        creditEnv,
      ),
      await liveGateway.fetch(
        makeRequest({
          headers: { "x-cubby-inference-funding": "subscription" },
        }),
        creditEnv,
      ),
      await liveGateway.fetch(
        makeRequest({ headers: { "cf-aig-byok-alias": "paid" } }),
        creditEnv,
      ),
      await liveGateway.fetch(
        makeRequest({ headers: { "cf-aig-byok-alias": undefined } }),
        creditEnv,
      ),
      await liveGateway.fetch(
        makeRequest({ headers: { "cf-aig-no-wholesale": "false" } }),
        creditEnv,
      ),
      await liveGateway.fetch(
        makeRequest({ headers: { "cf-aig-no-wholesale": undefined } }),
        creditEnv,
      ),
    ];
    for (const response of rejected) {
      expect(response.status).toBe(403);
      expect(await isEvaluationFundingRefused(response)).toBe(true);
    }
    expect(upstream).not.toHaveBeenCalled();

    const response = await liveGateway.fetch(makeRequest(), creditEnv);
    expect(response.status).toBe(429);
    expect(await isEvaluationFundingRefused(response)).toBe(false);
    expect(
      await isEvaluationFundingRefused(
        new Response("forbidden", { status: 403 }),
      ),
    ).toBe(false);
    expect(upstream).toHaveBeenCalledTimes(1);
    const forwardedHeaders = new Headers(upstream.mock.lastCall?.[1]?.headers);
    expect(forwardedHeaders.get("cf-aig-byok-alias")).toBe("subscriber-credit");
    expect(forwardedHeaders.get("cf-aig-no-wholesale")).toBe("true");
    expect(forwardedHeaders.get("cf-aig-collect-log-payload")).toBe("false");
    expect(forwardedHeaders.get("x-cubby-inference-funding")).toBeNull();
  },
);

it("preserves credit headers on forwarded requests without EVAL_BUDGET_URL", async () => {
  vi.stubGlobal("fetch", upstream);
  upstream.mockResolvedValue(new Response("ok"));
  await liveGateway.fetch(
    new Request("https://model.test/openai/responses", {
      method: "POST",
      headers: {
        "x-cubby-inference-funding": "openai_credit",
        "cf-aig-byok-alias": "subscriber-credit",
        "cf-aig-no-wholesale": "true",
      },
      body: JSON.stringify(responsesBody),
    }),
    env,
  );
  const headers = new Headers(upstream.mock.lastCall?.[1]?.headers);
  expect(headers.get("cf-aig-byok-alias")).toBe("subscriber-credit");
  expect(headers.get("cf-aig-no-wholesale")).toBe("true");
});

// Carried reservations must not be reclaimed or exceeded when concurrent
// guarded calls race for capacity.
it("admits credit calls while retaining earlier full-window reservations", async () => {
  const peer = await guardedPeer({ held: 0.2 });
  const uncredited = await liveGateway.fetch(
    new Request("https://model.test/anthropic/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: CHAT_PROVIDERS.anthropic.models.standard }),
    }),
    peer.gatewayEnv,
  );
  expect(uncredited.status).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
  const responses = await Promise.all([peer.send(), peer.send()]);
  expect(
    responses.map((response) => response.status).sort((a, b) => a - b),
  ).toEqual([200, 429]);
  const first = responses.find((response) => response.status === 200);
  if (!first) throw new Error("Guarded call was not admitted");
  const forwarded = upstream.mock.calls.find(([url]) =>
    String(url).startsWith(GATEWAY_BASE_URL),
  );
  if (!forwarded) throw new Error("Credit call never reached the gateway");
  const headers = new Headers(forwarded[1]?.headers);
  expect(headers.get("cf-aig-byok-alias")).toBe("subscriber-credit");
  expect(headers.get("cf-aig-no-wholesale")).toBe("true");
  peer.record(first);
  await peer.book.finish();
  expect(await peer.ledger()).toMatchObject({
    limitUsd: 1,
    accountedUsd: 0.01,
    outstandingUsd: 0.2,
    stopped: false,
    reservations: [{ id: "synthetic-held", maxCostUsd: 0.2 }],
  });
  peer.nextCase();
  const second = await peer.send();
  peer.record(second);
  await peer.book.finish();
  expect(await peer.ledger()).toMatchObject({
    accountedUsd: 0.02,
    outstandingUsd: 0.2,
  });
  const owned = books.pop();
  if (!owned) throw new Error("Missing synthetic replay book");
  try {
    await owned.book.close();
    vi.stubEnv("MAIL_REPLAY_CARRY_RESERVATIONS", "");
    await expect(liveReplayBudget()).rejects.toThrow("Reconcile");
    const path = join(owned.directory, "ledger.json");
    const held = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
      path,
      JSON.stringify({ ...held, stopped: true, stopReason: "other" }),
    );
    vi.stubEnv("MAIL_REPLAY_CARRY_RESERVATIONS", "1");
    await expect(liveReplayBudget()).rejects.toThrow(
      "accounting failure requires reconciliation",
    );
  } finally {
    await rm(owned.directory, { recursive: true, force: true });
  }
});

it("releases a fully read credit refusal only after its exact failed no-usage receipt", async () => {
  const peer = await guardedPeer();
  let refused = true;
  upstream.mockImplementation(async (url, init) =>
    String(url).startsWith("http://127.0.0.1:")
      ? actualFetch(url, init)
      : refused
        ? Response.json(
            { error: { code: "insufficient_quota" } },
            { status: 400 },
          )
        : new Response("synthetic stream"),
  );
  const response = await peer.send();
  expect(response.status).toBe(400);
  expect(await peer.ledger()).toMatchObject({
    outstandingUsd: 0.6,
    stopped: false,
    reservations: [
      {
        id: response.headers.get("cf-aig-log-id"),
        model: FAST_MODEL,
        maxCostUsd: 0.6,
        refused: true,
      },
    ],
  });
  // The funding fallback arrives before asynchronous telemetry is visible.
  peer.recordOnNextRead(response, "failed");
  refused = false;
  const recovered = await peer.send();
  expect(recovered.status).toBe(200);
  peer.record(recovered);
  await peer.book.finish();
  expect(await peer.ledger()).toMatchObject({
    accountedUsd: 0.01,
    outstandingUsd: 0,
    stopped: false,
  });
});

it("rejects when the budget server fails to acknowledge a refusal or failure report", async () => {
  vi.stubGlobal("fetch", upstream);
  upstream.mockImplementation(async (url, init) => {
    if (String(url) === "http://127.0.0.1:9/budget") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
      };
      if (payload.action === "reserve")
        return Response.json({ id: "synthetic-eval:refusal-fail" });
      if (payload.action === "refused")
        return new Response("budget stop rejected refusal", { status: 403 });
      return new Response("internal budget failure", { status: 500 });
    }
    return Response.json(
      { error: { code: "insufficient_quota" } },
      { status: 400 },
    );
  });

  await expect(
    liveGateway.fetch(
      new Request("https://model.test/openai/responses", {
        method: "POST",
        headers: {
          "cf-aig-byok-alias": "subscriber-credit",
          "cf-aig-no-wholesale": "true",
        },
        body: JSON.stringify({ model: FAST_MODEL }),
      }),
      { ...env, EVAL_BUDGET_URL: "http://127.0.0.1:9/budget" },
    ),
  ).rejects.toThrow(/refused-report failed \(403\)/u);

  upstream.mockImplementation(async (url, init) => {
    if (String(url) === "http://127.0.0.1:9/budget") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
      };
      if (payload.action === "reserve")
        return Response.json({ id: "synthetic-eval:stop-fail" });
      return new Response("budget unavailable", { status: 500 });
    }
    return new Response("upstream 500", { status: 500 });
  });

  await expect(
    liveGateway.fetch(
      new Request("https://model.test/openai/responses", {
        method: "POST",
        headers: {
          "cf-aig-byok-alias": "subscriber-credit",
          "cf-aig-no-wholesale": "true",
        },
        body: JSON.stringify({ model: FAST_MODEL }),
      }),
      { ...env, EVAL_BUDGET_URL: "http://127.0.0.1:9/budget" },
    ),
  ).rejects.toThrow(/failure-report failed \(500\)/u);
});

it.each([null, Number.NaN])(
  "stops on an unpriced physical receipt (%s)",
  async (standardCost) => {
    const peer = await guardedPeer();
    const response = await peer.send();
    peer.record(response, "succeeded", { standardCost });
    expect((await peer.send()).status).toBe(403);
    expect(await peer.ledger()).toMatchObject({
      accountedUsd: 0,
      outstandingUsd: 0.6,
      stopped: true,
    });
    await expect(peer.book.finish()).rejects.toThrow("Unpriced or ambiguous");
  },
);

it("does not release a physical reservation for an unrelated application-cache row", async () => {
  const peer = await guardedPeer();
  const response = await peer.send();
  peer.record(response, "succeeded", {
    gatewayLogId: "synthetic-cached-result",
    standardCost: 0,
  });
  expect((await peer.send()).status).toBe(429);
  await expect(peer.book.finish()).rejects.toThrow(
    "Missing physical-call receipts",
  );
  expect(await peer.ledger()).toMatchObject({
    accountedUsd: 0,
    outstandingUsd: 0.6,
    stopped: true,
  });
});

it.each(["transport", "http500"])(
  "retains unknown %s reservations and refuses another transmission",
  async (failure) => {
    const peer = await guardedPeer();
    upstream.mockImplementation(async (url, init) => {
      if (String(url).startsWith("http://127.0.0.1:"))
        return actualFetch(url, init);
      if (failure === "http500")
        return new Response("synthetic upstream error", { status: 500 });
      throw new Error("synthetic disconnected stream");
    });
    const result = await peer.send().then(
      (response) => response.status,
      (error: unknown) =>
        error instanceof Error ? error.message : "unknown failure",
    );
    expect(result).toBe(
      failure === "transport" ? "synthetic disconnected stream" : 500,
    );
    expect((await peer.send()).status).toBe(403);
    expect(() => peer.book.assertActive()).toThrow("Replay allowance stopped");
    expect(await peer.ledger()).toMatchObject({
      accountedUsd: 0,
      outstandingUsd: 0.6,
      stopped: true,
    });
    await expect(peer.book.finish()).rejects.toThrow(
      "Missing physical-call receipts",
    );
  },
);

// The live peer has no connected ChatGPT session; a subscription-only attempt
// must refuse explicitly rather than silently purchase OpenAI inference.
it("refuses unavailable subscription attempts without a paid transmission", async () => {
  vi.stubGlobal("fetch", upstream);
  const response = await liveGateway.fetch(
    new Request("https://ai-gateway.invalid/openai/responses", {
      method: "POST",
      headers: {
        "x-cubby-inference-funding": "subscription",
        "content-type": "application/json",
      },
      body: JSON.stringify(responsesBody),
    }),
    env,
  );
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    error: { code: "subscription_unavailable" },
  });
  expect(upstream).not.toHaveBeenCalled();
});
afterEach(async () => {
  for (const { book, directory } of books.splice(0)) {
    await book.close();
    await rm(directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
  upstream.mockReset();
  vi.unstubAllGlobals();
});

// Hosted Worker catalog reads timed out before paid admission. Preserve the
// fresh host-fetched response, including billing bounds, without a second read.
it("serves the live catalog snapshot without outbound inference or another catalog read", async () => {
  const catalog = JSON.stringify({
    openai: {
      models: {
        [FAST_MODEL]: {
          cost: { input: 1, output: 2 },
          limit: { context: 10_000, input: 9_000, output: 1_000 },
        },
      },
    },
  });
  const gatewayEnv = { ...env, PRICING_CATALOG: catalog };
  vi.stubGlobal("fetch", upstream);
  upstream.mockRejectedValue(new Error("Worker catalog transport timed out"));
  const response = await liveGateway.fetch(
    new Request("https://models.dev/api.json?type=all"),
    gatewayEnv,
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(catalog);
  expect(upstream).not.toHaveBeenCalled();
});

async function send(
  gatewayEnv: Parameters<typeof liveGateway.fetch>[1],
  pathname: string,
  body: string,
  contentType = "application/json",
  metadata?: string,
): Promise<{ url: string; body: string; headers: Headers }> {
  vi.stubGlobal("fetch", upstream);
  upstream.mockResolvedValue(new Response("ok"));
  await liveGateway.fetch(
    new Request(`https://ai-gateway.invalid${pathname}`, {
      method: "POST",
      headers: {
        "content-type": contentType,
        ...(metadata && { "cf-aig-metadata": metadata }),
      },
      body,
    }),
    gatewayEnv,
  );
  const [url, init] = upstream.mock.lastCall ?? [];
  return {
    url: String(url),
    body: await new Response(init?.body).text(),
    headers: new Headers(init?.headers),
  };
}

async function usage(gatewayEnv: Parameters<typeof liveGateway.fetch>[1]) {
  return (
    await liveGateway.fetch(
      new Request("https://live-gateway.test/usage"),
      gatewayEnv,
    )
  ).json();
}

it("swaps the configured model and effort into Responses calls", async () => {
  const swapped = {
    ...responsesBody,
    model: FAST_MODEL,
    reasoning: { effort: "high", summary: "auto" },
  };
  const sent = await send(
    agentEnv,
    "/openai/responses",
    JSON.stringify(responsesBody),
  );
  expect(sent.url).toBe(`${GATEWAY_BASE_URL}/openai/responses`);
  expect(JSON.parse(sent.body)).toEqual(swapped);
  expect(await usage(agentEnv)).toMatchObject({
    openai: { requests: 1, models: { [FAST_MODEL]: 1 } },
  });
  // Media types are case-insensitive; the swap must not depend on them.
  const mixedCase = await send(
    agentEnv,
    "/openai/responses",
    JSON.stringify(responsesBody),
    "Application/JSON; charset=utf-8",
  );
  expect(JSON.parse(mixedCase.body)).toEqual(swapped);
});

it("refuses a swap the Responses protocol cannot carry", async () => {
  // The peer rewrites only OpenAI Responses bodies; an Anthropic model there
  // would be sent upstream on the wrong protocol.
  await expect(
    send(
      { ...agentEnv, RESPONSES_MODEL: CHAT_PROVIDERS.anthropic.models.fast },
      "/openai/responses",
      JSON.stringify(responsesBody),
    ),
  ).rejects.toThrow(/OpenAI Responses/u);
  expect(upstream).not.toHaveBeenCalled();
});

it("strips SDK credentials before the gateway authorizes the call", async () => {
  vi.stubGlobal("fetch", upstream);
  upstream.mockResolvedValue(new Response("ok"));
  await liveGateway.fetch(
    new Request("https://ai-gateway.invalid/openai/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer sdk-placeholder",
        "x-api-key": "sdk-placeholder",
      },
      body: JSON.stringify(responsesBody),
    }),
    env,
  );
  const headers = new Headers(upstream.mock.lastCall?.[1]?.headers);
  expect(headers.get("authorization")).toBeNull();
  expect(headers.get("x-api-key")).toBeNull();
  expect(headers.get("cf-aig-authorization")).toBe("Bearer synthetic-token");
});

it("forwards unconfigured peers and other routes unchanged", async () => {
  const unchanged = JSON.stringify(responsesBody);
  expect((await send(env, "/openai/responses", unchanged)).body).toBe(
    unchanged,
  );
  expect(await usage(env)).toMatchObject({
    openai: { models: { [QUALITY_MODEL]: 1 } },
  });
  const messages = JSON.stringify({
    model: "synthetic-messages-model",
    max_tokens: 16,
  });
  expect((await send(agentEnv, "/anthropic/v1/messages", messages)).body).toBe(
    messages,
  );
  // Model counting is telemetry: a body it cannot read is still forwarded.
  await liveGateway.fetch(new Request("https://live-gateway.test/reset"), env);
  expect((await send(env, "/openai/responses", "{not json")).body).toBe(
    "{not json",
  );
  expect(await usage(env)).toMatchObject({
    openai: { requests: 1, models: {} },
  });
});

it("keeps the caller's labels under the launcher's environment", async () => {
  const sent = await send(
    env,
    "/anthropic/v1/messages",
    "{}",
    "application/json",
    JSON.stringify({
      environment: "production",
      feature: "field-suggestion",
      operation: "suggest",
      entityKind: "product",
      entityId: "synthetic-entity",
      runId: "synthetic-run",
    }),
  );
  expect(JSON.parse(sent.headers.get("cf-aig-metadata") ?? "{}")).toEqual({
    environment: "ci",
    feature: "field-suggestion",
    operation: "suggest",
    entityKind: "product",
  });
  const unlabelled = await send(env, "/anthropic/v1/messages", "{}");
  expect(JSON.parse(unlabelled.headers.get("cf-aig-metadata") ?? "{}")).toEqual(
    { environment: "ci", feature: "live-evaluation", operation: "proxy" },
  );
});

it("runs Workers AI through the account run route, scoped to evaluation", async () => {
  const input = { state: "synthetic", questions: {} };
  const sent = await send(
    env,
    `/workers-ai/run/${DECISION_MODEL}`,
    JSON.stringify(input),
    "application/json",
    JSON.stringify({ feature: "field-suggestion", operation: "decide" }),
  );
  expect(sent.url).toBe(
    `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/ai/run`,
  );
  expect(sent.headers.get("authorization")).toBe("Bearer synthetic-token");
  expect(sent.headers.get("cf-aig-gateway-id")).toBe("cubby");
  expect(sent.headers.get("cf-aig-skip-cache")).toBe("true");
  expect(JSON.parse(sent.headers.get("cf-aig-metadata") ?? "{}")).toEqual({
    environment: "ci",
    feature: "field-suggestion",
    operation: "decide",
  });
  expect(JSON.parse(sent.body)).toEqual({
    model: DECISION_MODEL,
    input,
  });

  upstream.mockClear();
  const response = await liveGateway.fetch(
    new Request(`https://ai-gateway.invalid/workers-ai/run/${DECISION_MODEL}`, {
      method: "POST",
      body: "{not json",
    }),
    env,
  );
  expect(response.status).toBe(400);
  expect(upstream).not.toHaveBeenCalled();
});

it("admits Gemini Decisions and OpenAI Decisions calls under the guarded replay budget", async () => {
  const peer = await guardedPeer();
  const gemini = await liveGateway.fetch(
    new Request("https://model.test/google-ai-studio/v1beta/decisions", {
      method: "POST",
      headers: {
        "x-cubby-inference-funding": "google_credit",
        "cf-aig-byok-alias": "subscriber-credit",
        "cf-aig-no-wholesale": "true",
      },
      body: JSON.stringify({
        model: INCLUDED_DECISION_MODEL,
        input: "synthetic",
        questions: {
          q0: { type: "choice", criteria: { c0: "red", c1: "blue" } },
          q1: { type: "choice", criteria: { c0: "yes", c1: "no" } },
        },
      }),
    }),
    peer.gatewayEnv,
  );
  expect(gemini.status).toBe(200);
  peer.record(gemini, "succeeded", {
    model: INCLUDED_DECISION_MODEL,
    standardCost: 0.001,
  });

  const openai = await liveGateway.fetch(
    new Request("https://model.test/openai/decisions", {
      method: "POST",
      headers: {
        "x-cubby-inference-funding": "openai_credit",
        "cf-aig-byok-alias": "subscriber-credit",
        "cf-aig-no-wholesale": "true",
      },
      body: JSON.stringify({
        model: FAST_MODEL,
        input: "synthetic",
        questions: [{ name: "q0", type: "choice", choices: [] }],
      }),
    }),
    peer.gatewayEnv,
  );
  expect(openai.status).toBe(200);
  peer.record(openai, "succeeded", {
    model: CHAT_CLASSIFIER_MODEL,
    standardCost: 0.002,
  });

  await peer.book.finish();
  expect(await peer.ledger()).toMatchObject({
    accountedUsd: 0.003,
    outstandingUsd: 0,
    stopped: false,
    reservations: [],
  });
});
