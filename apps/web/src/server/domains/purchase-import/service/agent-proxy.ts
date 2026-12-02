import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import { runShortcode } from "@cubby/schemas/purchase-import";
import {
  ACTIVE_RUN_STATUSES,
  AGENT_OBSERVATION_HEADER,
} from "@cubby/shared/client-constants";
import { scrubCredentialValues } from "@cubby/worker-tracing/scrub-error-message";
import { z } from "zod";

import { getPurchaseImportRunAgentNamespace } from "~/server/cf-env";
import { findOwnedMailDiscovery } from "~/server/domains/purchase-import/repo/gmail/discovery-run-read";
import {
  controlRun,
  loadRunScopeByShortcode,
  recordRunControlEvent,
} from "~/server/domains/run/repo/run-control";
import { workReadTransaction } from "~/server/generic/work-queue/repo/work-read-transaction";
import { delegatedRunHolds } from "~/server/http/authenticate";
import { currentParty } from "~/server/http/request-context";
import type {
  AuthenticatedRequestContext,
  CurrentParty,
} from "~/server/http/request-context";
import { jsonCursor } from "~/server/lib/json-cursor";

const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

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
}) {
  const scope = await loadRunScopeByShortcode(input.context.db, input.publicId);
  return delegatedRunHolds(scope, input.context.auth.userId, input.party)
    ? scope
    : null;
}

const position = z.object({
  messages: z.number().int().nonnegative(),
  settlements: z.number().int().nonnegative(),
});
const transcriptCursor = jsonCursor(
  position.extend({ run: z.string(), viewer: z.string() }),
  { prefix: "transcript1.", invalid: "Invalid transcript cursor" },
);

/** Inspect retained evidence without prompting, waking or controlling the Run. */
export async function readPurchaseAgentConversation(input: {
  publicId: string;
  context: AuthenticatedRequestContext;
  limit: number;
  cursor?: string;
}) {
  const agent = await workReadTransaction(input.context.db, async (db) => {
    const userId = input.context.auth.userId;
    const party = await currentParty(db, userId);
    if (!party)
      throw new Error("This login is not linked to a member ledger party yet.");
    if (
      await findOwnedMailDiscovery(db, input.publicId, {
        userId,
        ledgerPartyId: party.id,
      })
    )
      return null;
    const scope = await loadMemberAgentRunScope({
      ...input,
      context: { ...input.context, db },
      party,
    });
    if (!scope) throw new Error(FOREIGN_RUN);
    return scope.public.agentId;
  });
  if (agent === null)
    return {
      status: "absent" as const,
      messages: [],
      settlements: [],
      nextCursor: null,
    };
  const agents = getPurchaseImportRunAgentNamespace();
  if (!agents)
    throw new Error("Purchase Agent conversation service is unavailable");
  const after = input.cursor ? transcriptCursor.decode(input.cursor) : null;
  const viewer = input.context.auth.userId;
  if (after && (after.viewer !== viewer || after.run !== input.publicId))
    throw new Error("Transcript cursor belongs to a different Run or member");
  const url = new URL("https://purchase-agent.internal/transcript");
  url.searchParams.set("limit", String(input.limit));
  url.searchParams.set("messages", String(after?.messages ?? 0));
  url.searchParams.set("settlements", String(after?.settlements ?? 0));
  const response = await agents.getByName(agent).fetch(new Request(url));
  if (!response.ok) throw new Error(await response.text());
  const { next, ...conversation } = agentConversationSchema
    .extend({ next: position.nullable().optional() })
    .parse(redactAgentValue(z.json().parse(await response.json())));
  return {
    ...conversation,
    nextCursor: next
      ? transcriptCursor.encode({ ...next, run: input.publicId, viewer })
      : null,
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
  const publicId = runShortcode.parse(input.publicId);
  const scope = await loadMemberAgentRunScope({ ...input, publicId });
  if (!scope) return Response.json({ error: FOREIGN_RUN }, { status: 403 });
  const suffix = input.suffix?.replace(/^\/+|\/+$/gu, "") ?? "";
  if (!allowedSuffix.test(suffix)) {
    return Response.json(
      { error: "Agent resource was not found" },
      { status: 404 },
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
      { status: 409 },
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
      { status: 503 },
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
  const redacted = await redactJsonAgentResponse(response);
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
    read && suffix !== "stream" ? "/transcript" : `/${suffix}`,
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

async function redactJsonAgentResponse(response: Response) {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    return redactAgentEventStream(response);
  }
  if (!contentType.includes("application/json")) return response;
  const body = await response.json().catch(() => null);
  const parsed = z.json().safeParse(body);
  if (!parsed.success) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("set-cookie");
  return Response.json(redactAgentValue(parsed.data), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function redactAgentEventStream(response: Response) {
  if (!response.body) return response;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          controller.enqueue(encoder.encode(`${redactAgentEventLine(line)}\n`));
        }
      },
      flush(controller) {
        pending += decoder.decode();
        if (pending)
          controller.enqueue(encoder.encode(redactAgentEventLine(pending)));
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

const SECRET_KEY = /(?:authorization|cookie|password|secret|token)$/iu;
const BINARY_VALUE = /^(?:data:|[A-Za-z0-9+/]{4096,}={0,2}$)/u;

type AgentJsonValue = z.infer<ReturnType<typeof z.json>>;

function redactAgentValue(value: AgentJsonValue): AgentJsonValue {
  const array = z.array(z.json()).safeParse(value);
  if (array.success) return array.data.map(redactAgentValue);
  const text = z.string().safeParse(value);
  if (text.success) {
    return BINARY_VALUE.test(text.data)
      ? "[binary omitted]"
      : scrubCredentialValues(text.data);
  }
  const object = z.record(z.string(), z.json()).safeParse(value);
  if (!object.success) return value;
  return Object.fromEntries(
    Object.entries(object.data).map(([key, child]) => [
      key,
      SECRET_KEY.test(key) ? "[redacted]" : redactAgentValue(child),
    ]),
  );
}
