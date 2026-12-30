import {
  DOORBELL_PATH,
  DOORBELL_SINCE_PARAM,
  type DoorbellTopic,
  doorbellTopic,
} from "~/lib/doorbell";
import {
  getDatabaseFreshnessNamespace,
  getImageProcessingNamespace,
} from "~/server/cf-env";
import { getCaptureCommandPort } from "~/server/db/freshness/client";
import {
  type AuthPolicy,
  BROWSER_AUTH,
  CAPTURE_COMMAND_AUTH,
  crossSiteCookieRequest,
  DEVICE_AUTH,
  isChallenge,
} from "~/server/http/authenticate";
import { isCaptureExtensionOrigin } from "~/server/http/capture-origin";
import {
  consumeCaptureDoorbellTicket,
  presentedSessionToken,
  readDoorbellSession,
  rememberCaptureDoorbellTicket,
  rememberDoorbellSession,
  sessionTokenHash,
} from "~/server/http/doorbell-session-cache";
import { authenticate } from "~/server/http/member-authenticate";

/** Non-Capture topics' credential policy and the Durable Object that owns subscribers. */
const topics = {
  "household.changed": {
    policy: BROWSER_AUTH,
    owner: () =>
      getDatabaseFreshnessNamespace()?.getByName("household", {
        locationHint: "wnam",
      }),
  },
  "imageProcessing.work": {
    policy: DEVICE_AUTH,
    owner: () => getImageProcessingNamespace()?.getByName("household"),
  },
} satisfies Record<
  Exclude<DoorbellTopic, "capture.commands">,
  {
    policy: AuthPolicy;
    owner: () => { fetch(request: Request): Promise<Response> } | undefined;
  }
>;

const CAPTURE_TICKET_PROTOCOL_PREFIX = "cubby.capture.";
const TICKET_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function captureCommandTicketProtocol(
  headers: Headers,
): { protocol: string; ticket: string } | null {
  const raw = headers.get("sec-websocket-protocol");
  if (!raw) return null;
  const matches = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(CAPTURE_TICKET_PROTOCOL_PREFIX));
  const [protocol] = matches;
  if (matches.length !== 1 || !protocol) return null;
  const ticket = protocol.slice(CAPTURE_TICKET_PROTOCOL_PREFIX.length);
  if (!TICKET_UUID_PATTERN.test(ticket)) return null;
  return { protocol, ticket };
}

function captureTicketResponseHeaders(request: Request): Headers {
  const headers = new Headers({
    "Cache-Control": "no-store",
    Vary: "Origin",
  });
  const origin = request.headers.get("origin");
  if (origin && isCaptureExtensionOrigin(request)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
  }
  return headers;
}

function captureDurableObjectRequest(url: URL): Request {
  const forwardedUrl = new URL(DOORBELL_PATH, url.origin);
  forwardedUrl.searchParams.set("topic", "capture.commands");
  const since = url.searchParams.get(DOORBELL_SINCE_PARAM);
  if (since !== null)
    forwardedUrl.searchParams.set(DOORBELL_SINCE_PARAM, since);
  return new Request(forwardedUrl, {
    method: "GET",
    headers: { Upgrade: "websocket" },
  });
}

function withNegotiatedProtocol(
  response: Response,
  protocol: string,
): Response {
  // SAFETY: Cloudflare extends Response with this documented upgrade slot.
  const webSocket = (response as Response & { webSocket?: WebSocket })
    .webSocket;
  if (response.status !== 101 || !webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set("Sec-WebSocket-Protocol", protocol);
  // SAFETY: Cloudflare extends ResponseInit with `webSocket` for 101 upgrades.
  return new Response(null, {
    status: 101,
    headers,
    webSocket,
  } as ResponseInit & { webSocket: WebSocket });
}

async function handleCaptureTicketIssue(request: Request): Promise<Response> {
  if (!isCaptureExtensionOrigin(request))
    return new Response("Capture extension required", { status: 403 });
  const headers = captureTicketResponseHeaders(request);
  const presented = presentedSessionToken(request.headers, {
    ignoreSessionData: true,
  });
  const tokenHash =
    presented?.credential === "cookie"
      ? await sessionTokenHash(presented.token)
      : null;
  let session = tokenHash ? await readDoorbellSession(tokenHash) : null;
  if (!session) {
    const authenticated = await authenticate(request, CAPTURE_COMMAND_AUTH);
    if (isChallenge(authenticated))
      return new Response(authenticated.message, {
        status: authenticated.status,
        headers,
      });
    if (!authenticated.session)
      return new Response("Valid session required", { status: 401, headers });
    session = {
      userId: authenticated.context.auth.userId,
      sessionId: authenticated.session.id,
      expiresAtMs: authenticated.session.expiresAt?.getTime() ?? null,
    };
    if (tokenHash)
      await rememberDoorbellSession({
        tokenHash,
        ...session,
      });
  }
  if (session.expiresAtMs !== null && session.expiresAtMs <= Date.now())
    return new Response("Valid session required", { status: 401, headers });
  const ticket = crypto.randomUUID();
  const stored = await rememberCaptureDoorbellTicket({
    ticket,
    ...session,
  });
  if (!stored)
    return new Response("Doorbell topic unavailable", { status: 503, headers });
  return Response.json({ ticket }, { headers });
}

async function handleCaptureCommandUpgrade(
  request: Request,
  url: URL,
): Promise<Response> {
  if (!isCaptureExtensionOrigin(request))
    return new Response("Capture extension required", { status: 403 });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response("WebSocket upgrade required", { status: 426 });
  if (url.searchParams.has("ticket"))
    return new Response("Ticket must not appear in URL", { status: 400 });
  const presented = captureCommandTicketProtocol(request.headers);
  if (!presented)
    return new Response("Valid notification ticket required", { status: 401 });
  const session = await consumeCaptureDoorbellTicket(presented.ticket);
  if (!session)
    return new Response("Valid notification ticket required", { status: 401 });
  const stub = getCaptureCommandPort(session.userId);
  if (!stub) return new Response("Doorbell topic unavailable", { status: 503 });
  const response = await stub.fetch(captureDurableObjectRequest(url));
  return withNegotiatedProtocol(response, presented.protocol);
}

/**
 * Authenticate the upgrade once and hand it to the topic's owner. Auth refuses
 * a cross-origin cookie upgrade; native clients send a bearer token. Capture
 * exchanges a verified browser cookie via POST for a one-time 30s ticket and
 * upgrades with `Sec-WebSocket-Protocol: cubby.capture.<ticket>` without cookies.
 */
export async function handleDoorbellUpgrade(
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "POST")
    return new Response("Doorbell subscriptions use GET", { status: 405 });
  const topic = doorbellTopic.safeParse(url.searchParams.get("topic"));
  if (!topic.success)
    return new Response(
      `Unknown doorbell topic; expected one of ${doorbellTopic.options.join(", ")}`,
      { status: 400 },
    );
  if (request.method === "POST") {
    if (topic.data !== "capture.commands")
      return new Response("Doorbell subscriptions use GET", { status: 405 });
    return handleCaptureTicketIssue(request);
  }
  if (topic.data === "capture.commands")
    return handleCaptureCommandUpgrade(request, url);
  const { policy, owner } = topics[topic.data];
  const presented = presentedSessionToken(request.headers);
  // The cache skips only verification: the credential and origin rules hold.
  const tokenHash =
    presented &&
    policy.credentials.some((value) => value === presented.credential) &&
    !(presented.credential === "cookie" && crossSiteCookieRequest(request))
      ? await sessionTokenHash(presented.token)
      : null;
  const cached = tokenHash ? await readDoorbellSession(tokenHash) : null;
  if (!cached) {
    const authenticated = await authenticate(request, policy);
    if (isChallenge(authenticated))
      return new Response(authenticated.message, {
        status: authenticated.status,
      });
    if (tokenHash && authenticated.session)
      await rememberDoorbellSession({
        tokenHash,
        userId: authenticated.context.auth.userId,
        sessionId: authenticated.session.id,
        expiresAtMs: authenticated.session.expiresAt?.getTime() ?? null,
      });
  }
  const stub = owner();
  if (!stub) return new Response("Doorbell topic unavailable", { status: 503 });
  return stub.fetch(request);
}
