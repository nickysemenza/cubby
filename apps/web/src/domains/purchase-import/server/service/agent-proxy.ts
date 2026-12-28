import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import { browserLiveStateSchema } from "@cubby/schemas/browser-repair";
import type { RunId } from "@cubby/schemas/identifiers";
import { runShortcode } from "@cubby/schemas/purchase-import";
import {
  ACTIVE_RUN_STATUSES,
  AGENT_OBSERVATION_HEADER,
} from "@cubby/schemas/values/client-constants";
import { z } from "zod";

import {
  redactAgentValue,
  type AgentJsonValue,
} from "~/domains/purchase-agent/server/service/transcript-value";
import { overlayLiveBrowserRepairState } from "~/domains/retailer-capture/server/repo/browser-repair-state";
import {
  controlRun,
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
const allowedSuffix = /^(?:|abort|stream)$/u;

const FOREIGN_RUN = "Import Run does not belong to this member";

/**
 * Every read or control of a Run's agent holds the Run delegation rule: a
 * photo Run may be owned by the other member's party. Callers check it before
 * any dispatch or Run control.
 */
async function loadMemberAgentRunScope(input: {
  publicId: string;
  context: AuthenticatedRequestContext;
  party: CurrentParty;
  readOnly?: boolean;
}) {
  const scope = await findRunScopeByShortcode(input.context.db, input.publicId);
  if (!scope) return null;
  const ownsHistory =
    input.readOnly &&
    scope.public.purpose === "agent_work" &&
    scope.actorUserId === input.context.auth.userId &&
    scope.ledgerPartyId === input.party.id;
  // Strict actor + party ownership for `purchase_repair` conversations (UI
  // SSE/history/abort), keeping `delegatedRunHolds` (and MCP delegation)
  // excluded for `purchase_repair`.
  const ownsPurchaseRepair =
    scope.public.purpose === "purchase_repair" &&
    scope.actorUserId === input.context.auth.userId &&
    scope.ledgerPartyId === input.party.id;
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

/**
 * Stop a Run and its live agent, in this order: the caller proved it holds the
 * agent, the Run is cancelled, the coordinator is told, the event is recorded.
 * An agent that is not loaded keeps the abort for its next page
 * (`agent-host.ts`), so telling it can succeed after the Run has ended.
 */
async function abortAgent(input: {
  scope: NonNullable<Awaited<ReturnType<typeof loadMemberAgentRunScope>>>;
  publicId: string;
  context: AuthenticatedRequestContext;
  cancel: () => Promise<unknown>;
  request: Request;
}): Promise<Response | null> {
  await input.cancel();
  const agents = getPurchaseImportRunAgentNamespace();
  if (!agents) return null;
  const response = await runCoordinator(
    agents,
    input.scope.public.agentId,
  ).fetch(input.request);
  if (response.ok)
    await recordRunControlEvent(input.context.db, input.context.actorContext, {
      runPublicId: input.publicId,
      action: "abort",
    });
  return response;
}

const AGENT_UNAVAILABLE = "Purchase Agent conversation service is unavailable";

/** `run.command` abort_agent. `cancel` checks the command and ends the Run. */
export async function abortPurchaseAgent(input: {
  publicId: string;
  context: AuthenticatedRequestContext;
  party: CurrentParty;
  cancel: () => Promise<unknown>;
}) {
  const scope = await loadMemberAgentRunScope(input);
  if (!scope) throw createAppError("RUN_CONTROL_REFUSED", FOREIGN_RUN);
  const response = await abortAgent({
    ...input,
    scope,
    request: new Request("https://purchase-agent.internal/abort", {
      method: "POST",
    }),
  });
  if (!response?.ok)
    throw new Error(
      `The Run was stopped, but its agent did not answer: ${response ? await response.text() : AGENT_UNAVAILABLE}`,
    );
}

export function purchaseAgentRequestIsWritable(input: {
  method: string;
  status: string;
  suffix: string;
}) {
  return (
    input.method === "GET" ||
    input.method === "HEAD" ||
    input.suffix === "abort" ||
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
      suffix,
    })
  ) {
    return Response.json(
      { error: "Terminal import runs are view-only" },
      { status: 409, headers },
    );
  }

  const forwarded = createPurchaseAgentRequest(input.request, suffix);
  // RUN-COMMANDS-OLD: the run page posts here until it sends abort_agent.
  const aborts = input.request.method === "POST" && suffix === "abort";
  const agents = getPurchaseImportRunAgentNamespace();
  const response = aborts
    ? await abortAgent({
        scope,
        publicId,
        context: input.context,
        request: forwarded,
        cancel: () =>
          controlRun(input.context.db, input.context.actorContext, {
            runPublicId: publicId,
            action: "cancel",
          }),
      })
    : agents
      ? await runCoordinator(agents, scope.public.agentId).fetch(forwarded)
      : null;
  if (!response)
    return Response.json(
      { error: AGENT_UNAVAILABLE },
      { status: 503, headers },
    );
  if (response.ok && input.request.method === "POST" && !aborts) {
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
    body:
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : request.body,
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

async function redactJsonAgentResponse(
  response: Response,
  overlay?: BrowserRepairOverlayContext,
) {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    return redactAgentEventStream(response, overlay);
  }
  if (!contentType.includes("application/json")) return response;
  const body = await response.json().catch(() => null);
  const parsed = z.json().safeParse(body);
  if (!parsed.success) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("set-cookie");
  const redactedValue = await applyBrowserRepairOverlayToValue(
    redactAgentValue(parsed.data),
    overlay,
  );
  return Response.json(redactedValue, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function overlayAgentEventLine(
  line: string,
  overlay: BrowserRepairOverlayContext | undefined,
): Promise<string> {
  const redacted = redactAgentEventLine(line);
  if (!overlay || !redacted.startsWith("data:")) return redacted;
  const prefix = redacted.startsWith("data: ") ? "data: " : "data:";
  const raw = redacted.slice(prefix.length);
  if (!raw || raw === "[DONE]" || !raw.includes('"browserState"')) {
    return redacted;
  }
  try {
    const parsed = z.json().parse(JSON.parse(raw));
    const overlaid = await applyBrowserRepairOverlayToValue(parsed, overlay);
    return `${prefix}${JSON.stringify(overlaid)}`;
  } catch {
    return redacted;
  }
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
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("set-cookie");
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function redactAgentEventLine(line: string) {
  if (!line.startsWith("data:")) return line;
  const prefix = line.startsWith("data: ") ? "data: " : "data:";
  const raw = line.slice(prefix.length);
  if (!raw || raw === "[DONE]") return line;
  try {
    return `${prefix}${JSON.stringify(redactAgentValue(z.json().parse(JSON.parse(raw))))}`;
  } catch {
    // Streaming protocol sentinels and partial/non-JSON event data contain no
    // structured tool payload to redact. Never rewrite their wire format.
    return line;
  }
}
