import {
  agentConversationSchema,
  type AgentConversation,
} from "@cubby/schemas/agent-conversation";
import type { BrowserCompanionSettings } from "@cubby/schemas/browser-companion";
import type { RunId } from "@cubby/schemas/identifiers";
import { runShortcode } from "@cubby/schemas/purchase-import";
import {
  ACTIVE_RUN_STATUSES,
  AGENT_OBSERVATION_HEADER,
} from "@cubby/schemas/values/client-constants";
import { z } from "zod";

import {
  jsonText,
  redactAgentValue,
  type AgentJsonValue,
} from "~/domains/purchase-agent/server/service/transcript-value";
import {
  maskBlockedSites,
  namesBlockedSite,
} from "~/domains/retailer-capture/server/policy/browser-policy";
import { overlayLiveBrowserRepairState } from "~/domains/retailer-capture/server/repo/browser-repair-state";
import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import { readMemberSettings } from "~/domains/retailer-capture/server/repo/settings";
import {
  controlRun,
  findRunScopeByShortcode,
  recordRunControlEvent,
} from "~/domains/run/server/repo/run-control";
import { getPurchaseImportRunAgentNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db";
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
  if (!agents)
    throw new Error("Purchase Agent conversation service is unavailable");
  const response = await agents.getByName(scope.public.agentId).fetch(
    new Request("https://purchase-agent.internal/transcript", {
      method: "GET",
    }),
  );
  if (!response.ok) throw new Error(await response.text());
  const parsed = agentConversationSchema.parse(
    redactAgentValue(z.json().parse(await response.json())),
  );
  if (scope.public.purpose !== "purchase_repair") return parsed;
  const { db, auth } = input.context;
  const settings = await readMemberSettings(db, {
    userId: auth.userId,
    ledgerPartyId: input.party.id,
  });
  return {
    ...parsed,
    messages: hideBlockedMessages(parsed.messages, settings),
    ...(parsed.browserState && {
      browserState: await overlayLiveBrowserRepairState(
        db,
        scope.public.runId,
        parsed.browserState,
        settings,
      ),
    }),
  };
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

  if (input.request.method === "POST" && suffix === "abort")
    await controlRun(input.context.db, input.context.actorContext, {
      runPublicId: publicId,
      action: "cancel",
    });

  const agents = getPurchaseImportRunAgentNamespace();
  if (!agents) {
    return Response.json(
      { error: "Purchase Agent conversation service is unavailable" },
      { status: 503, headers },
    );
  }

  const response = await agents
    .getByName(scope.public.agentId)
    .fetch(createPurchaseAgentRequest(input.request, suffix));
  if (response.ok && input.request.method === "POST") {
    await recordRunControlEvent(input.context.db, input.context.actorContext, {
      runPublicId: publicId,
      action: suffix === "abort" ? "abort" : "prompt",
    });
  }
  const browserRepairOverlay =
    scope.public.purpose === "purchase_repair"
      ? {
          db: input.context.db,
          runId: scope.public.runId,
          member: {
            userId: input.context.auth.userId,
            ledgerPartyId: input.party.id,
          },
        }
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
  member: CaptureMember;
};

/** Strip explicit `undefined` object properties before `z.json()` validation. */
export function normalizeAgentJsonValue(value: unknown): AgentJsonValue {
  const serialized = JSON.stringify(value);
  return z
    .json()
    .parse(serialized === undefined ? null : JSON.parse(serialized));
}

const HIDDEN = "Hidden, because you block this site in Capture.";

/** A repair Run's transcript without the parts that name a blocked site. */
export const hideBlockedMessages = (
  messages: AgentConversation["messages"],
  settings: BrowserCompanionSettings,
): AgentConversation["messages"] =>
  messages.map((message) => ({
    ...maskBlockedSites({ ...message, parts: [] }, settings),
    parts: message.parts.map((part) => {
      if (!namesBlockedSite(part, settings)) return part;
      if (part.type !== "tool") return { type: "text", text: HIDDEN };
      const { errorText, refs: _refs, ...call } = part;
      return {
        ...call,
        input: {},
        ...(part.output !== undefined && { output: HIDDEN }),
        ...(errorText && { errorText: HIDDEN }),
      };
    }),
  }));

async function applyBrowserRepairOverlayToValue(
  value: AgentJsonValue,
  overlay: BrowserRepairOverlayContext | undefined,
): Promise<AgentJsonValue> {
  if (!overlay || !value || typeof value !== "object" || Array.isArray(value))
    return value;
  const settings = await readMemberSettings(overlay.db, overlay.member);
  if (!("messages" in value))
    // One call's saved arguments and result.
    return namesBlockedSite(value, settings)
      ? { args: HIDDEN, result: HIDDEN, diagnostics: [] }
      : value;
  const conversation = agentConversationSchema.parse(value);
  return normalizeAgentJsonValue({
    ...value,
    messages: hideBlockedMessages(conversation.messages, settings),
    ...(conversation.browserState && {
      browserState: await overlayLiveBrowserRepairState(
        overlay.db,
        overlay.runId,
        conversation.browserState,
        settings,
      ),
    }),
  });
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
  const parsed = jsonText.safeParse(raw);
  if (!parsed.success) return redacted;
  try {
    const overlaid = await applyBrowserRepairOverlayToValue(
      parsed.data,
      overlay,
    );
    return `${prefix}${JSON.stringify(overlaid)}`;
  } catch {
    // An unchecked snapshot could show a blocked site. The next one is whole.
    return ":";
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
