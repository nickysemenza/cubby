import type { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import type {
  WebFetchAttemptInput,
  WebFetchOutcome,
} from "@cubby/schemas/web-fetch";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { z } from "zod";

import {
  egressCall,
  webFetchEgress,
} from "~/server/generic/web-fetch/repo/egress-client";
import {
  cleanContentType,
  redactCredentialText,
  redactWebUrl,
} from "~/server/generic/web-fetch/service/redact";
import { createLogger } from "~/server/observability/log";

import { retryAfterMs, SHOP_RESOURCE } from "../policy/oauth";
import type { ShopOrderSearch } from "../policy/read";

const log = createLogger("shop.mcp");

export class ShopRateLimitedError extends Error {
  readonly code = "shop_rate_limited";
  constructor(
    readonly retryAfterMs: number,
    readonly source: z.infer<typeof shopRateLimitSource> = "local_gate",
    readonly detail?: string,
  ) {
    super(
      detail
        ? `shop_rate_limited: Retry after ${retryAfterMs} ms (${detail}).`
        : `shop_rate_limited: Retry after ${retryAfterMs} ms.`,
    );
  }
}

export class ShopUpstreamRejectedError extends Error {
  readonly code = "upstream_response_rejected";
  constructor(
    readonly tool: string,
    readonly detail?: string,
  ) {
    super(
      detail
        ? `Shop ${tool} failed (upstream_response_rejected): ${detail}`
        : `Shop ${tool} failed (upstream_response_rejected).`,
    );
  }
}

/** Where each outbound Shop MCP request is reported (`/system/fetches`). */
export type ShopFetchTelemetry = (
  attempt: WebFetchAttemptInput,
) => Promise<unknown>;

const egressTelemetry: ShopFetchTelemetry = async (attempt) => {
  const egress = webFetchEgress();
  if (egress) await egress.recordAttempt(attempt);
};

function shopFetchOutcome(status: number | null): WebFetchOutcome {
  if (status === null) return "error";
  if (status === 401 || status === 403) return "auth_wall";
  if (status === 429) return "bot_blocked";
  return status < 400 ? "ok" : "error";
}

type ShopAccess = {
  accessToken(): Promise<string>;
  retryAfterMs(): Promise<number>;
  limit(ms: number, upstream?: boolean): Promise<number>;
  recordSuccess?(): Promise<void>;
};

const shopError = z.object({
  code: z.string(),
  retry_after: z.coerce.number().positive().optional(),
  retryAfter: z.coerce.number().positive().optional(),
});
const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const readResult = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.unknown()).default([]),
  structuredContent: z.unknown().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
const record = z.record(z.string(), z.json());
const profile = z
  .object({
    buyer: z
      .object({ email: z.email().nullish() })
      .catchall(z.json())
      .nullish(),
  })
  .catchall(z.json());
const orders = z
  .object({
    orders: z.array(record).optional(),
    shipments: z.array(record).optional(),
  })
  .catchall(z.json());

/** Every invocation owns its transport and closes it, including on a refusal.
 * Only account and order calls attach the member's credential. */
export class ShopMcpClient {
  constructor(
    private readonly account: ShopAccess | null,
    private readonly upstream: typeof fetch = (input, init) =>
      fetch(input, init),
    private readonly telemetry: ShopFetchTelemetry = egressTelemetry,
  ) {}

  /** Best-effort trace of one MCP request: never the bearer token, never a failed call. */
  private async recordFetch(input: {
    tool: string;
    url: string;
    status: number | null;
    contentType: string | null;
    startedAt: number;
    /** The exact access token, removed from any traced text. */
    token: string | null;
    error?: unknown;
  }) {
    const durationMs = Math.max(0, Date.now() - input.startedAt);
    const host = new URL(SHOP_RESOURCE).host;
    await egressCall(
      "recordAttempt",
      () =>
        this.telemetry({
          caller: "shop_mcp",
          entityType: null,
          entityId: null,
          runId: null,
          host,
          requestedUrl: redactWebUrl(input.url),
          finalUrl: null,
          redirects: [],
          tiers: [
            {
              tier: "direct_http",
              status: input.status,
              bytes: 0,
              durationMs,
              rejectReason: null,
            },
          ],
          outcome: shopFetchOutcome(input.status),
          httpStatus: input.status,
          contentType: cleanContentType(input.contentType),
          durationMs,
          browserMsUsed: null,
          title: `Shop MCP ${input.tool}`,
          contentPreview: null,
          errorDetail:
            input.error === undefined
              ? null
              : redactCredentialText(
                  input.error instanceof Error
                    ? input.error.message
                    : String(input.error),
                  [input.token],
                ),
          replayTarget: null,
        }),
      null,
    );
  }

  private async call(
    name:
      | "search_orders"
      | "get_order"
      | "get_account"
      | "lookup_catalog"
      | "get_product",
    args: Record<string, unknown>,
  ) {
    const remaining = (await this.account?.retryAfterMs()) ?? 0;
    if (remaining > 0) throw new ShopRateLimitedError(remaining);
    const authorized =
      name === "search_orders" ||
      name === "get_order" ||
      name === "get_account";
    if (authorized && !this.account) throw new Error("Shop account required.");
    const token = authorized ? await this.account?.accessToken() : null;
    const limit = (ms: number, http429: boolean) =>
      this.account?.limit(ms, http429) ?? ms;
    let limited: ShopRateLimitedError | undefined;
    const transport = new StreamableHTTPClientTransport(
      new URL(SHOP_RESOURCE),
      {
        fetch: async (input, init) => {
          // A discovery/list failure can be swallowed by the SDK cache.
          // Check the gate for every outbound request as well as on admission.
          if (limited) throw limited;
          const wait = (await this.account?.retryAfterMs()) ?? 0;
          if (wait > 0) {
            limited = new ShopRateLimitedError(wait);
            throw limited;
          }
          const request = new Request(input, { ...init, redirect: "manual" });
          if (new URL(request.url).origin !== SHOP_RESOURCE)
            throw new Error("Unexpected Shop transport origin.");
          if (token && request.headers.get("Mcp-Name") === name)
            request.headers.set("Authorization", `Bearer ${token}`);
          const startedAt = Date.now();
          let response: Response;
          try {
            response = await this.upstream(request, { redirect: "manual" });
          } catch (error) {
            await this.recordFetch({
              tool: name,
              url: request.url,
              status: null,
              contentType: null,
              startedAt,
              token: token ?? null,
              error,
            });
            throw error;
          }
          await this.recordFetch({
            tool: name,
            url: request.url,
            status: response.status,
            contentType: response.headers.get("Content-Type"),
            startedAt,
            token: token ?? null,
          });
          if (response.status === 429) {
            const delay = retryAfterMs(
              response.headers.get("Retry-After"),
              Date.now(),
            );
            const waitMs = await limit(delay, true);
            log.warn("shop_rate_limited", {
              tool: name,
              source: "http_429",
              requestedMs: delay,
              retryAfterMs: waitMs,
            });
            limited = new ShopRateLimitedError(waitMs, "http_429");
            await response.body?.cancel();
            throw limited;
          }
          return response;
        },
      },
    );
    const client = new Client(
      { name: "Cubby", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await client.connect(transport);
      const result = readResult.parse(
        await client.callTool({ name, arguments: args }),
      );
      const refusal = shopError.safeParse(
        result._meta?.["com.shopify/error"],
      ).data;
      // Upstream text may echo the bearer token: redact the whole text first,
      // so truncation can never leave a partial token behind for a sink.
      const clean = (text: string) =>
        redactCredentialText(text, [token], 2_000).trim().slice(0, 200);
      const rawDetail = textBlock.safeParse(result.content[0]).data?.text;
      const detail = rawDetail === undefined ? undefined : clean(rawDetail);
      if (refusal?.code === "rate_limited") {
        const rawRetryAfterSec = refusal.retry_after ?? refusal.retryAfter;
        const requestedMs = (rawRetryAfterSec ?? 60) * 1000;
        const waitMs = await limit(requestedMs, true);
        const summary =
          detail ||
          (result._meta ? clean(JSON.stringify(result._meta)) : undefined);
        log.warn("shop_rate_limited", {
          tool: name,
          source: "upstream_tool",
          rawRetryAfterSec: rawRetryAfterSec ?? null,
          requestedMs,
          retryAfterMs: waitMs,
          detail: summary ?? null,
        });
        limited = new ShopRateLimitedError(waitMs, "upstream_tool", summary);
        throw limited;
      }
      if (result.isError) {
        if (refusal?.code === "upstream_response_rejected")
          throw new ShopUpstreamRejectedError(name, detail || undefined);
        throw new Error(
          detail
            ? `Shop ${name} failed (${refusal?.code ?? "tool_error"}): ${detail}`
            : `Shop ${name} failed (${refusal?.code ?? "tool_error"}).`,
        );
      }
      const parsed =
        result.structuredContent !== undefined
          ? record.parse(result.structuredContent)
          : record.parse(JSON.parse(textBlock.parse(result.content[0]).text));
      await this.account?.recordSuccess?.();
      return parsed;
    } catch (error) {
      // The SDK wraps transport exceptions. Preserve the typed admission error.
      if (limited) throw limited;
      // Typed refusals were built from already-redacted text; keep their type.
      if (error instanceof ShopUpstreamRejectedError) throw error;
      // A transport error that echoes the bearer token never leaves this call.
      if (token && error instanceof Error && error.message.includes(token))
        // oxlint-disable-next-line preserve-caught-error -- the cause carries the token this rethrow removes.
        throw new Error(redactCredentialText(error.message, [token], 2_000));
      throw error;
    } finally {
      await client.close();
    }
  }

  async searchOrders(input: ShopOrderSearch = {}) {
    return orders.parse(await this.call("search_orders", { orders: input }));
  }
  async getOrder(id: string) {
    return orders.parse(await this.call("get_order", { id }));
  }
  async getAccount() {
    return profile.parse(await this.call("get_account", {}));
  }
  lookupCatalog(ids: string[]) {
    return this.call("lookup_catalog", { catalog: { ids } });
  }
  getProduct(id: string) {
    return this.call("get_product", { catalog: { id } });
  }
}
