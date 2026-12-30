import { runAgentCommands } from "./background-tasks.ts";
import { BROWSER_TARGET } from "./capture-origins.ts";
import { isAllowedCaptureOrigin, readState } from "./state.ts";
import { isUpdateActivating } from "./updater.ts";

const TOPIC = "capture.commands";
const PING_INTERVAL_MS = 22_000;
const MAX_FAILURES = 3;

// All retries, the revision cursor and any pending wake belong to exactly
// one installation, member grant and origin. Discard them together on change.
type Subscription = {
  origin: string;
  installation: string;
  grant: string;
  lifetime: AbortController;
  socket?: WebSocket;
  connecting: boolean;
  revision?: string;
  handshaken: boolean;
  retry?: ReturnType<typeof setTimeout>;
  ping?: ReturnType<typeof setTimeout>;
  failures: number;
  lastExpiry?: number;
  polling: boolean;
  queued: boolean;
};
let active: Subscription | undefined;
let version = 0;

export function disconnectCommandDoorbell() {
  version++;
  const previous = active;
  active = undefined;
  if (!previous) return;
  previous.lifetime.abort();
  clearTimeout(previous.ping);
  clearTimeout(previous.retry);
  previous.socket?.close();
}

/**
 * True while the command doorbell WebSocket is open and has completed its
 * server handshake (`ready`/`ring`) for `grantId` with no active failures.
 */
export function isCommandDoorbellHealthy(grantId: string): boolean {
  if (!active || active.grant !== grantId) return false;
  return (
    active.socket?.readyState === WebSocket.OPEN &&
    active.handshaken &&
    active.failures === 0
  );
}

// Coalesce simultaneous signals, including a command enqueued while the
// preceding one is being acknowledged. Never start evidence discovery.
async function wake(channel: Subscription) {
  channel.queued = true;
  if (channel.polling) return;
  channel.polling = true;
  try {
    while (channel.queued) {
      if (active !== channel || isUpdateActivating()) break;
      channel.queued = false;
      await runAgentCommands(1, undefined, "interactive", channel.grant).catch(
        (error: unknown) => console.warn("Capture command poll failed.", error),
      );
    }
  } finally {
    channel.polling = false;
  }
}

function retry(channel: Subscription, immediate = false) {
  if (active !== channel || isUpdateActivating()) return;
  if (!immediate && ++channel.failures >= MAX_FAILURES) return;
  channel.retry = setTimeout(
    () => {
      channel.retry = undefined;
      if (active === channel) void syncCommandDoorbell().catch(() => {});
    },
    immediate ? 0 : 1000 * 2 ** (channel.failures - 1),
  );
}

function subscribe(channel: Subscription, socket: WebSocket) {
  channel.socket = socket;
  channel.handshaken = false;
  const current = () => active === channel && channel.socket === socket;
  let awaitingPong = false;
  function keepAlive() {
    channel.ping = setTimeout(() => {
      if (!current() || socket.readyState !== WebSocket.OPEN) return;
      if (awaitingPong) return socket.close();
      awaitingPong = true;
      socket.send("ping");
      keepAlive();
    }, PING_INTERVAL_MS);
  }
  socket.addEventListener("open", () => {
    if (current()) keepAlive();
  });
  socket.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (!current() || typeof event.data !== "string") return;
    if (event.data === "pong") {
      awaitingPong = false;
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(event.data);
    } catch {
      return;
    }
    if (
      !frame ||
      typeof frame !== "object" ||
      !("topic" in frame) ||
      frame.topic !== TOPIC ||
      !("type" in frame) ||
      (frame.type !== "ring" && frame.type !== "ready") ||
      !("revision" in frame) ||
      typeof frame.revision !== "string" ||
      !/^[0-9a-f-]{36}$/iu.test(frame.revision)
    )
      return;
    channel.failures = 0;
    channel.handshaken = true;
    channel.revision = frame.revision;
    if (frame.type === "ring") void wake(channel);
  });
  socket.addEventListener("close", (event) => {
    if (!current()) return;
    clearTimeout(channel.ping);
    channel.socket = undefined;
    // An expired subscription closes on the next ring. Reconnect with the
    // cursor immediately, but bound retries on incompatible deployments.
    if (event.code === 1008) {
      if (/read-only/iu.test(event.reason)) {
        channel.failures = MAX_FAILURES;
        return;
      }
      const now = Date.now();
      const rapid = now - (channel.lastExpiry ?? 0) < 10_000;
      channel.lastExpiry = now;
      if (!rapid) {
        // The server discovers expiry while delivering a command. Claim
        // through the grant-checked endpoint while the socket renews.
        // Keep the old cursor so a failed claim still gets a catch-up ring.
        if (
          event.reason === "Reconnect to authenticate again" &&
          channel.revision
        )
          void wake(channel);
        return retry(channel, true);
      }
    }
    retry(channel);
  });
}

async function connect(channel: Subscription) {
  channel.connecting = true;
  const url = new URL("/api/doorbell", channel.origin);
  url.searchParams.set("topic", TOPIC);
  try {
    // Chrome omits Lax cookies on WebSocket upgrades. Exchange the session
    // via authenticated fetch. Never store the ticket or put it in a URL.
    const response = await fetch(url, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([
        channel.lifetime.signal,
        AbortSignal.timeout(8000),
      ]),
    });
    if (!response.ok) {
      if (response.status >= 500) retry(channel);
      else channel.failures = MAX_FAILURES;
      return;
    }
    const { ticket } = (await response.json()) as { ticket?: unknown };
    if (active !== channel || isUpdateActivating()) return;
    if (typeof ticket !== "string" || !/^[0-9a-f-]{36}$/iu.test(ticket)) {
      channel.failures = MAX_FAILURES;
      return;
    }
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (channel.revision) url.searchParams.set("since", channel.revision);
    subscribe(channel, new WebSocket(url, "cubby.capture." + ticket));
  } catch {
    retry(channel);
  } finally {
    channel.connecting = false;
  }
}

export async function syncCommandDoorbell(
  options: { retryUnsupported?: boolean; immediate?: boolean } = {},
) {
  if (BROWSER_TARGET !== "chrome" || typeof WebSocket !== "function") return;
  const seq = ++version;
  const { connection, config, paused } = await readState();
  if (seq !== version) return;
  const grant = config?.config.grant.id;
  if (
    !connection ||
    !grant ||
    paused ||
    connection.refusedAt ||
    connection.signedOut ||
    isUpdateActivating() ||
    !isAllowedCaptureOrigin(connection.origin)
  ) {
    disconnectCommandDoorbell();
    return;
  }
  const { origin, installationId: installation } = connection;
  if (
    !active ||
    active.grant !== grant ||
    active.origin !== origin ||
    active.installation !== installation
  ) {
    disconnectCommandDoorbell();
    active = {
      origin,
      installation,
      grant,
      lifetime: new AbortController(),
      connecting: false,
      handshaken: false,
      failures: 0,
      queued: false,
      polling: false,
    };
  }
  if (active.socket || active.connecting || !navigator.onLine) return;
  if (active.failures >= MAX_FAILURES) {
    if (!options.retryUnsupported) return;
    active.failures = MAX_FAILURES - 1;
  }
  if (active.retry !== undefined) {
    if (!options.immediate) return;
    clearTimeout(active.retry);
    active.retry = undefined;
  }
  await connect(active);
}
