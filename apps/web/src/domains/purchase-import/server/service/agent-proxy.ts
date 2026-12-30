import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import { browserLiveStateSchema } from "@cubby/schemas/browser-repair";
import type { RunId } from "@cubby/schemas/identifiers";
import { runShortcode } from "@cubby/schemas/purchase-import";
import {
  ACTIVE_RUN_STATUSES,
  AGENT_OBSERVATION_HEADER,
} from "@cubby/schemas/values/client-constants";
import * as Sentry from "@sentry/tanstackstart-react";
import { z } from "zod";

import {
  redactAgentValue,
  type AgentJsonValue,
} from "~/domains/purchase-agent/server/service/transcript-value";
import { overlayLiveBrowserRepairState } from "~/domains/retailer-capture/server/repo/browser-repair-state";
import { runAgentStoppableBy } from "~/domains/run/server/repo/control-scope";
import {
  findRunScopeByShortcode,
  recordRunControlEvent,
} from "~/domains/run/server/repo/run-control";
import {
  getPurchaseImportRunAgentNamespace,
  runCoordinator,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { delegatedRunHolds } from "~/server/http/authenticate";
import type {
  AuthenticatedRequestContext,
  CurrentParty,
} from "~/server/http/request-context";

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

const detailSuffix = /^calls\/[a-f0-9]{64}$/u;
const allowedSuffix = /^(?:|stream)$/u;

const FOREIGN_RUN = "Import Run does not belong to this member";

/**
 * Every read of a Run's agent, and every message sent to it, holds the Run
 * delegation rule: a photo Run may be owned by the other member's party. The
 * transcript quotes private mail and pages, so control of the Run is not
 * enough. Stopping the agent reads nothing and has its own rule
 * (`abortPurchaseAgent`).
 */
async function loadMemberAgentRunScope(input: {
  publicId: string;
  context: AuthenticatedRequestContext;
  party: CurrentParty;
  readOnly?: boolean;
}) {
  const scope = await findRunScopeByShortcode(input.context.db, input.publicId);
  if (!scope) return null;
  const ownsRun =
    scope.actorUserId === input.context.auth.userId &&
    scope.ledgerPartyId === input.party.id;
  const ownsHistory =
    input.readOnly && scope.public.purpose === "agent_work" && ownsRun;
  // Strict actor + party ownership for `purchase_repair` conversations (UI
  // SSE/history), keeping `delegatedRunHolds` (and MCP delegation)
  // excluded for `purchase_repair`.
  const ownsPurchaseRepair =
    scope.public.purpose === "purchase_repair" && ownsRun;
  return ownsHistory ||
    ownsPurchaseRepair ||
    delegatedRunHolds(scope, input.context.auth.userId, input.party)
    ? scope
    : null;
}

/** Inspect retained evidence without prompting, waking or controlling the Run. */
export async function readPurchaseAgentConversation(input: {
  publicId: string;
  context: AuthenticatedRequestContext;
  party: CurrentParty;
}) {
  const scope = await loadMemberAgentRunScope({ ...input, readOnly: true });
  if (!scope) throw new Error(FOREIGN_RUN);
  const agents = getPurchaseImportRunAgentNamespace();
  if (!agents) throw new Error(AGENT_UNAVAILABLE);
  const response = await runCoordinator(agents, scope.public.agentId).fetch(
    new Request("https://purchase-agent.internal/transcript", {
      method: "GET",
    }),
  );
  if (!response.ok) throw new Error(await response.text());
  const parsed = agentConversationSchema.parse(
    redactAgentValue(z.json().parse(await response.json())),
  );
  if (scope.public.purpose === "purchase_repair" && parsed.browserState) {
    return {
      ...parsed,
      browserState: await overlayLiveBrowserRepairState(
        input.context.db,
        scope.public.runId,
        parsed.browserState,
      ),
    };
  }
  return parsed;
}

const AGENT_UNAVAILABLE = "Purchase Agent conversation service is unavailable";

/**
 * `run.command` abort_agent, for any member who may stop the agent
 * (`runAgentStoppableBy`). `cancel` checks the command and ends the Run.
 * Nothing the agent holds is returned.
 */
export async function abortPurchaseAgent(input: {
  publicId: string;
  context: AuthenticatedRequestContext;
  party: CurrentParty;
  cancel: () => Promise<unknown>;
}) {
  const scope = await findRunScopeByShortcode(input.context.db, input.publicId);
  if (
    !scope ||
    !runAgentStoppableBy(
      {
        purpose: scope.public.purpose,
        actorUserId: scope.actorUserId,
        ledgerPartyId: scope.ledgerPartyId,
      },
      { actor: input.context.actorContext, partyId: input.party.id },
    )
  )
    throw createAppError("RUN_CONTROL_REFUSED", FOREIGN_RUN);
  // Record cancellation first. The coordinator keeps the abort even when its agent is unloaded.
  await input.cancel();
  const agents = getPurchaseImportRunAgentNamespace();
  const response = agents
    ? await runCoordinator(agents, scope.public.agentId).fetch(
        new Request("https://purchase-agent.internal/abort", {
          method: "POST",
        }),
      )
    : null;
  if (!response?.ok)
    throw new Error(
      `The Run was stopped, but its agent did not answer: ${response ? await response.text() : AGENT_UNAVAILABLE}`,
    );
}

export function purchaseAgentRequestIsWritable(input: {
  method: string;
  status: string;
}) {
  return (
    input.method === "GET" ||
    input.method === "HEAD" ||
    ACTIVE_STATUSES.has(input.status)
  );
}

export async function proxyPurchaseAgentRequest(input: {
  request: Request;
  publicId: string;
  suffix?: string;
  context: AuthenticatedRequestContext;
  party: CurrentParty;
}) {
  const headers = { "Cache-Control": "private, no-store" };
  const parsed = runShortcode.safeParse(input.publicId);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid run identifier" },
      { status: 400, headers },
    );
  }
  const publicId = parsed.data;
  const scope = await loadMemberAgentRunScope({
    ...input,
    publicId,
    readOnly: input.request.method === "GET" || input.request.method === "HEAD",
  });
  if (!scope)
    return Response.json({ error: FOREIGN_RUN }, { status: 403, headers });
  const suffix = input.suffix?.replace(/^\/+|\/+$/gu, "") ?? "";
  if (
    !allowedSuffix.test(suffix) &&
    !(input.request.method === "GET" && detailSuffix.test(suffix))
  ) {
    return Response.json(
      { error: "Agent resource was not found" },
      { status: 404, headers },
    );
  }
  if (
    !purchaseAgentRequestIsWritable({
      method: input.request.method,
      status: scope.public.status,
    })
  ) {
    return Response.json(
      { error: "Terminal import runs are view-only" },
      { status: 409, headers },
    );
  }

  const forwarded = createPurchaseAgentRequest(input.request, suffix);
  const agents = getPurchaseImportRunAgentNamespace();
  const response = agents
    ? await runCoordinator(agents, scope.public.agentId).fetch(forwarded)
    : null;
  if (!response)
    return Response.json(
      { error: AGENT_UNAVAILABLE },
      { status: 503, headers },
    );
  if (response.ok && input.request.method === "POST") {
    await recordRunControlEvent(input.context.db, input.context.actorContext, {
      runPublicId: publicId,
      action: "prompt",
    });
  }
  const browserRepairOverlay =
    scope.public.purpose === "purchase_repair"
      ? { db: input.context.db, runId: scope.public.runId }
      : undefined;
  const redacted = await redactJsonAgentResponse(
    response,
    browserRepairOverlay,
  );
  // A Run whose agent is not loaded answers with retained storage as JSON. A
  // finite SSE snapshot lets the observer reconnect until the agent streams.
  if (
    input.request.method === "GET" &&
    suffix === "stream" &&
    redacted.ok &&
    (redacted.headers.get("content-type") ?? "").includes("application/json")
  )
    return new Response(`data: ${JSON.stringify(await redacted.json())}\n\n`, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        [AGENT_OBSERVATION_HEADER]: "snapshot",
      },
    });
  return redacted;
}

/** Keep the caller's transport lifecycle and credentials at the Worker boundary. */
export function createPurchaseAgentRequest(
  request: Request,
  suffix: string,
): Request {
  const read = request.method === "GET" || request.method === "HEAD";
  const internal = new URL(
    read && suffix !== "stream" && !detailSuffix.test(suffix)
      ? "/transcript"
      : `/${suffix}`,
    "https://purchase-agent.internal",
  );
  internal.search = new URL(request.url).search;
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.delete("cookie");
  headers.delete("host");
  return new Request(internal, {
    method: read ? "GET" : request.method,
    headers,
    body: read ? undefined : request.body,
    redirect: "manual",
    signal: request.signal,
  });
}

type BrowserRepairOverlayContext = {
  db: Database;
  runId: RunId;
};

/** Strip explicit `undefined` object properties before `z.json()` validation. */
export function normalizeAgentJsonValue(value: unknown): AgentJsonValue {
  const serialized = JSON.stringify(value);
  return z
    .json()
    .parse(serialized === undefined ? null : JSON.parse(serialized));
}

async function applyBrowserRepairOverlayToValue(
  value: AgentJsonValue,
  overlay: BrowserRepairOverlayContext | undefined,
): Promise<AgentJsonValue> {
  if (
    !overlay ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !("browserState" in value)
  ) {
    return value;
  }
  const parsedState = browserLiveStateSchema.safeParse(value.browserState);
  if (!parsedState.success) return value;
  const merged = await overlayLiveBrowserRepairState(
    overlay.db,
    overlay.runId,
    parsedState.data,
  );
  return {
    ...value,
    browserState: normalizeAgentJsonValue(merged),
  };
}

function redactedResponseHeaders(response: Response) {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("set-cookie");
  return headers;
}

async function redactJsonAgentResponse(
  response: Response,
  overlay?: BrowserRepairOverlayContext,
) {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    return redactAgentEventStream(response, overlay);
  }
  if (!contentType.includes("application/json")) return response;
  if ([204, 205, 304].includes(response.status)) {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: redactedResponseHeaders(response),
    });
  }
  let value: AgentJsonValue;
  try {
    value = z.json().parse(await response.json());
  } catch {
    return Response.json(
      { error: "Purchase Agent returned an invalid JSON response" },
      {
        status: response.ok ? 502 : response.status,
        headers: { "cache-control": "private, no-store" },
      },
    );
  }
  const redactedValue = await applyBrowserRepairOverlayToValue(
    redactAgentValue(value),
    overlay,
  );
  return Response.json(redactedValue, {
    status: response.status,
    statusText: response.statusText,
    headers: redactedResponseHeaders(response),
  });
}

async function overlayAgentEventLine(
  line: string,
  overlay: BrowserRepairOverlayContext | undefined,
): Promise<string> {
  const event = readRedactedAgentEvent(line);
  if (!event) return line;
  let value = event.value;
  if (overlay) {
    try {
      value = await applyBrowserRepairOverlayToValue(value, overlay);
    } catch (error) {
      Sentry.captureException(error, {
        tags: { operation: "purchase-agent-browser-overlay" },
      });
    }
  }
  return `${event.prefix}${JSON.stringify(value)}`;
}

function redactAgentEventStream(
  response: Response,
  overlay?: BrowserRepairOverlayContext,
) {
  if (!response.body) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const out = await overlayAgentEventLine(line, overlay);
          controller.enqueue(encoder.encode(`${out}\n`));
        }
      },
      async flush(controller) {
        pending += decoder.decode();
        if (pending) {
          const out = await overlayAgentEventLine(pending, overlay);
          controller.enqueue(encoder.encode(out));
        }
      },
    }),
  );
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: redactedResponseHeaders(response),
  });
}

function readRedactedAgentEvent(line: string) {
  if (!line.startsWith("data:")) return null;
  const prefix = line.startsWith("data: ") ? "data: " : "data:";
  const raw = line.slice(prefix.length);
  if (!raw || raw === "[DONE]") return null;
  try {
    return { prefix, value: redactAgentValue(z.json().parse(JSON.parse(raw))) };
  } catch {
    // Leave protocol sentinels and non-JSON data in their original wire format.
    return null;
  }
}

export function redactAgentEventLine(line: string) {
  const event = readRedactedAgentEvent(line);
  return event ? `${event.prefix}${JSON.stringify(event.value)}` : line;
}
