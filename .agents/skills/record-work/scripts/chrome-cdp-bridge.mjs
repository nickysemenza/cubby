#!/usr/bin/env node
/**
 * Persistent Chrome DevTools Protocol (CDP) bridge over a private local Unix socket.
 *
 * Chrome 136+ (chrome://inspect/#remote-debugging) shows an "Allow remote
 * debugging?" prompt every time a new browser WebSocket connects to
 * ws://127.0.0.1:9222/devtools/browser. Running this daemon once holds a single
 * WebSocket open and serves bounded read-only tab/extractor commands over a
 * user-private (0700) Unix domain socket so the member only approves debugging
 * once per session.
 *
 * Security & lifecycle guarantees:
 *   - Socket directory is created and verified as user-owned mode 0700 (not a symlink);
 *     the Unix socket file is chmod 0600.
 *   - Live healthy listeners are detected before binding so a second start does not
 *     clobber an active session.
 *   - Every CDP command and socket call has a bounded timeout (default 15s, max 60s).
 *   - `open` and `navigate` wait explicitly for document readiness and surface
 *     navigation error details.
 *   - Tabs created via `open` are tracked as owned targets; `close` guards non-owned
 *     tabs unless `force: true`. `cleanup_owned` keeps failed tabs available for
 *     retry, and shutdown (including SIGINT / SIGTERM) attempts remaining tabs.
 *   - `extract` runs curated read-only extractors (`page_meta`, `text_snapshot`,
 *     `next_data`, `json_ld`, `order_links`) only on approved http(s) origins.
 *   - `wait-for` (and `--wait-selector` / `--wait-text` on `open` / `navigate`)
 *     polls read-only inside the page until a CSS selector exists and/or the
 *     page text contains a substring, bounded by the command timeout, so SPA
 *     hydration does not need shell polling loops.
 *   - `shutdown` replies before tearing down the HTTP server, socket, and
 *     browser WebSocket, so the shutdown request never waits on itself.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
export const MAX_COMMAND_TIMEOUT_MS = 60_000;
export const MAX_REQUEST_BYTES = 1024 * 1024;
const READY_POLL_INTERVAL_MS = 100;
const CLEANUP_TAB_TIMEOUT_MS = 3_000;
const SHUTDOWN_FORCE_CLOSE_MS = 1_000;

export const USAGE = `Usage: chrome-cdp-bridge.mjs <command> [args] [--socket PATH] [--timeout MS] [--allow-origin ORIGIN ...]

Commands:
  serve [--cdp URL]                          Start the daemon (one browser WebSocket per session)
  ping                                       Report connection state and owned tabs
  targets                                    List page tabs
  open <url> [--foreground] [--no-wait] [--wait-selector CSS] [--wait-text TEXT]
                                             Open an owned tab and wait for readiness (and content)
  navigate <targetId> <url> [--no-wait] [--wait-selector CSS] [--wait-text TEXT]
  wait-for <targetId> [--selector CSS] [--text TEXT]
                                             Wait until the selector exists and/or page text contains TEXT
  extract <targetId> <page_meta|text_snapshot|next_data|json_ld|order_links>
  eval <targetId> <expression>               Evaluate a read-only expression (promises are awaited)
  mhtml <targetId> <file.mhtml>              Save the rendered page to a new private file
  close <targetId> [--force]                 Close an owned tab (--force for pre-existing tabs)
  cleanup-owned                              Close every tab this bridge opened
  shutdown                                   Close owned tabs, reply, then stop the daemon

Every command is bounded by --timeout (default ${DEFAULT_COMMAND_TIMEOUT_MS}ms, max ${MAX_COMMAND_TIMEOUT_MS}ms).`;

export const DEFAULT_CDP_URL =
  process.env.CHROME_CDP_URL || "ws://127.0.0.1:9222/devtools/browser";

export function defaultSocketPath() {
  if (process.env.CHROME_CDP_BRIDGE_SOCKET) {
    return process.env.CHROME_CDP_BRIDGE_SOCKET;
  }
  const uid =
    typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const dir =
    process.env.CHROME_CDP_BRIDGE_DIR ||
    path.join(os.tmpdir(), `cubby-chrome-cdp-${uid}`);
  return path.join(dir, "bridge.sock");
}

/** Curated, strictly read-only in-page extractors for retailer evidence. */
export const APPROVED_READ_EXTRACTORS = Object.freeze({
  page_meta: `(() => ({
    url: location.href,
    origin: location.origin,
    title: document.title || null,
    readyState: document.readyState,
    canonicalUrl: document.querySelector('link[rel="canonical"]')?.href || null,
  }))()`,
  text_snapshot: `(() => ({
    url: location.href,
    title: document.title || null,
    text: (document.body?.innerText || "").slice(0, 40000),
  }))()`,
  next_data: `(() => {
    const el = document.querySelector('script#__NEXT_DATA__');
    if (!el || !el.textContent) return null;
    try { return JSON.parse(el.textContent); } catch { return null; }
  })()`,
  json_ld: `(() => {
    const out = [];
    for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
      if (!el.textContent) continue;
      try { out.push(JSON.parse(el.textContent)); } catch {}
    }
    return out;
  })()`,
  order_links: `(() => {
    const seen = new Set();
    const links = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.href;
      if (!href || seen.has(href)) continue;
      if (!/(order|receipt|invoice|purchase|shipment|track)/i.test(href + " " + (a.textContent || ""))) continue;
      seen.add(href);
      links.push({ href, text: (a.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 160) });
      if (links.length >= 200) break;
    }
    return links;
  })()`,
});

/**
 * Normalize a read-only content wait condition. Returns null when neither a
 * selector nor a text substring is given.
 */
export function normalizeWaitCondition({ selector, text } = {}) {
  const normalized = {};
  if (selector !== undefined && selector !== null && selector !== "") {
    if (typeof selector !== "string") {
      throw new Error("wait selector must be a CSS selector string");
    }
    normalized.selector = selector;
  }
  if (text !== undefined && text !== null && text !== "") {
    if (typeof text !== "string") {
      throw new Error("wait text must be a string");
    }
    normalized.text = text;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

/**
 * Build the read-only in-page probe for a wait condition. Every given
 * condition must hold: the selector matches an element, and the page's
 * rendered text (falling back to textContent) contains the substring.
 * When `allowedOrigins` is passed (even as `[]`), the probe also enforces the
 * origin policy atomically against `location.href` before reading the DOM.
 */
export function buildWaitForExpression(
  { selector, text },
  allowedOrigins = null,
) {
  const originGuard =
    allowedOrigins === null
      ? ""
      : (() => {
          const normalizedAllowed = (allowedOrigins || [])
            .filter(Boolean)
            .map((entry) => new URL(entry).origin);
          return `
    const href = String(location.href || "");
    if (!href || href === "about:blank") {
      return { matched: false, pendingNavigation: true, url: href };
    }
    let parsed;
    try { parsed = new URL(href); }
    catch { return { matched: false, unapprovedUrl: href }; }
    const allowed = ${JSON.stringify(normalizedAllowed)};
    const isHttps = parsed.protocol === "https:";
    const isExplicitHttp = parsed.protocol === "http:" && allowed.includes(parsed.origin);
    if ((!isHttps && !isExplicitHttp) || (allowed.length > 0 && !allowed.includes(parsed.origin))) {
      return { matched: false, unapprovedUrl: href };
    }`;
        })();
  return `(() => {${originGuard}
    const selector = ${JSON.stringify(selector ?? null)};
    const text = ${JSON.stringify(text ?? null)};
    if (selector !== null) {
      let el;
      try { el = document.querySelector(selector); }
      catch (err) { return { matched: false, invalidSelector: String(err && err.message || err) }; }
      if (!el) return { matched: false };
    }
    if (text !== null) {
      const body = document.body;
      const haystack = (body && body.innerText) || (document.documentElement && document.documentElement.textContent) || "";
      if (!haystack.includes(text)) return { matched: false };
    }
    return { matched: true, url: location.href };
  })()`;
}

export function clampTimeoutMs(
  value,
  fallback = DEFAULT_COMMAND_TIMEOUT_MS,
  max = MAX_COMMAND_TIMEOUT_MS,
) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(25, Math.min(Math.round(num), max));
}

/**
 * Create and verify a private (0700), user-owned, non-symlink parent directory
 * for the Unix domain socket.
 */
export function ensurePrivateSocketDir(socketPath) {
  const dir = path.dirname(path.resolve(socketPath));
  if (fs.existsSync(dir)) {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(
        `Refusing to use non-directory or symlink socket dir: ${dir}`,
      );
    }
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error(`Socket dir ${dir} is not owned by the current user.`);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(
        `Socket dir ${dir} has insecure permissions (${(stat.mode & 0o777).toString(8)}); expected 0700.`,
      );
    }
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  const verified = fs.lstatSync(dir);
  if (verified.isSymbolicLink() || !verified.isDirectory()) {
    throw new Error(`Socket dir ${dir} failed safety verification.`);
  }
  if ((verified.mode & 0o077) !== 0) {
    throw new Error(
      `Socket dir ${dir} permissions could not be locked to 0700.`,
    );
  }
  return dir;
}

/**
 * Normalize and enforce origin allowlist policy for read extractors and eval.
 * Refuses privileged/non-web schemes (`chrome:`, `file:`, `javascript:`, etc.)
 * and enforces exact origin matching whenever `allowedOrigins` is configured.
 */
export function assertApprovedOrigin(urlString, allowedOrigins = []) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid URL for origin check: ${String(urlString)}`);
  }
  const normalizedAllowed = (allowedOrigins || [])
    .filter(Boolean)
    .map((entry) => new URL(entry).origin);

  const isHttps = parsed.protocol === "https:";
  const isExplicitHttp =
    parsed.protocol === "http:" && normalizedAllowed.includes(parsed.origin);

  if (!isHttps && !isExplicitHttp) {
    throw new Error(
      `Refused unapproved protocol ${parsed.protocol} for origin ${parsed.origin}. Only https: (or explicitly allowed origins) are permitted.`,
    );
  }
  if (
    normalizedAllowed.length > 0 &&
    !normalizedAllowed.includes(parsed.origin)
  ) {
    throw new Error(
      `Origin ${parsed.origin} is not in allowedOrigins (${normalizedAllowed.join(", ")}).`,
    );
  }
  return parsed.origin;
}

export function parseArgs(argv) {
  const flags = {};
  const allowOrigins = [];
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--allow-origin") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        allowOrigins.push(next);
        i++;
      }
      continue;
    }
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  if (allowOrigins.length > 0) flags.allowOrigins = allowOrigins;
  return { flags, positional };
}

export function callSocket(
  socketPath,
  payload,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS + 2_000,
) {
  const boundedTimeout = clampTimeoutMs(
    timeoutMs,
    DEFAULT_COMMAND_TIMEOUT_MS + 2_000,
    MAX_COMMAND_TIMEOUT_MS + 2_000,
  );
  // A saved page carries its photos, so it is far larger than other answers.
  const maxResponseBytes =
    MAX_REQUEST_BYTES * (payload.action === "mhtml" ? 64 : 4);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: "/",
        method: "POST",
        // A pooled keep-alive socket outlives the bridge, so a later call would
        // fail with EPIPE instead of saying the socket is gone.
        agent: false,
        headers: { "Content-Type": "application/json" },
        timeout: boundedTimeout,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          if (bytes > maxResponseBytes) {
            req.destroy(new Error("Bridge response exceeded size limit"));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          const raw = Buffer.concat(chunks, bytes).toString("utf8");
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error(raw || `HTTP ${res.statusCode}`));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(
        new Error(`Bridge socket request timed out after ${boundedTimeout}ms`),
      );
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

async function probeLiveBridge(socketPath) {
  if (!fs.existsSync(socketPath)) return false;
  try {
    const res = await callSocket(socketPath, { action: "ping" }, 1_500);
    return Boolean(res?.ok && res?.result?.connected);
  } catch {
    return false;
  }
}

/**
 * Start an in-process hardened CDP bridge server. Exported for unit testing
 * and CLI `serve`.
 */
export async function createBridgeServer({
  socketPath = defaultSocketPath(),
  cdpUrl = DEFAULT_CDP_URL,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  allowedOrigins = [],
  createWebSocket = (url) => new WebSocket(url),
  logger = console,
} = {}) {
  const defaultTimeout = clampTimeoutMs(
    commandTimeoutMs,
    DEFAULT_COMMAND_TIMEOUT_MS,
  );
  const serverAllowedOrigins = [
    ...allowedOrigins,
    ...(process.env.CHROME_CDP_ALLOWED_ORIGINS
      ? process.env.CHROME_CDP_ALLOWED_ORIGINS.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : []),
  ];

  ensurePrivateSocketDir(socketPath);
  if (await probeLiveBridge(socketPath)) {
    throw new Error(
      `A healthy chrome-cdp-bridge listener is already running on ${socketPath}; reuse it instead of starting another daemon.`,
    );
  }

  let ws = null;
  let nextId = 1;
  let closed = false;
  const serverRef = { current: null };
  const pending = new Map(); // id -> { resolve, reject, timer, method }
  const sessions = new Map(); // targetId -> sessionId
  const ownedTargets = new Set(); // targetIds created by this bridge via `open`
  const pageLoadWaiters = new Map(); // sessionId -> Set<() => void>
  const enabledPageSessions = new Set();

  function forgetTarget(targetId) {
    ownedTargets.delete(targetId);
    const sessionId = sessions.get(targetId);
    if (sessionId) enabledPageSessions.delete(sessionId);
    sessions.delete(targetId);
  }

  function notifyLoadEvent(sessionId) {
    const waiters = pageLoadWaiters.get(sessionId);
    if (!waiters) return;
    pageLoadWaiters.delete(sessionId);
    for (const wake of waiters) wake();
  }

  function connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws?.close();
        } catch {
          // Best-effort close on connect timeout.
        }
        reject(new Error(`CDP connect timed out after ${defaultTimeout}ms`));
      }, defaultTimeout);

      ws = createWebSocket(cdpUrl);
      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        logger.log?.(`[chrome-cdp-bridge] connected to ${cdpUrl}`);
        resolve();
      });
      ws.addEventListener("error", (err) => {
        const message = err?.message || String(err);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(message));
        }
      });
      ws.addEventListener("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("CDP WebSocket closed before connecting"));
        }
        for (const { reject: rej, timer: t } of pending.values()) {
          clearTimeout(t);
          rej(new Error("CDP WebSocket closed"));
        }
        pending.clear();
        sessions.clear();
        enabledPageSessions.clear();
        for (const waiters of pageLoadWaiters.values()) {
          for (const wake of waiters) wake();
        }
        pageLoadWaiters.clear();
        ws = null;
        if (!closed && serverRef.current?.listening) {
          closed = true;
          void teardown();
        }
      });
      ws.addEventListener("message", (evt) => {
        let msg;
        try {
          msg = JSON.parse(String(evt.data));
        } catch {
          return;
        }
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method === "Target.detachedFromTarget") {
          for (const [tid, sid] of sessions.entries()) {
            if (sid === msg.params?.sessionId) {
              sessions.delete(tid);
              enabledPageSessions.delete(sid);
            }
          }
        } else if (msg.method === "Target.targetDestroyed") {
          const tid = msg.params?.targetId;
          if (tid) forgetTarget(tid);
        } else if (msg.method === "Page.loadEventFired" && msg.sessionId) {
          notifyLoadEvent(msg.sessionId);
        }
      });
    });
  }

  function send(method, params = {}, sessionId, timeoutMs = defaultTimeout) {
    if (!ws || ws.readyState !== 1) {
      return Promise.reject(new Error("CDP WebSocket not connected"));
    }
    const bounded = clampTimeoutMs(timeoutMs, defaultTimeout);
    const id = nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(
          new Error(`CDP command timed out after ${bounded}ms: ${method}`),
        );
      }, bounded);
      pending.set(id, { resolve, reject, timer, method });
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async function ensureSession(targetId, timeoutMs = defaultTimeout) {
    if (!targetId) throw new Error("targetId is required");
    if (sessions.has(targetId)) return sessions.get(targetId);
    const { sessionId } = await send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      undefined,
      timeoutMs,
    );
    sessions.set(targetId, sessionId);
    return sessionId;
  }

  async function ensurePageEnabled(sessionId, timeoutMs = defaultTimeout) {
    if (enabledPageSessions.has(sessionId)) return;
    await send("Page.enable", {}, sessionId, timeoutMs);
    enabledPageSessions.add(sessionId);
  }

  async function getTargetUrl(targetId, timeoutMs = defaultTimeout) {
    const { targetInfos } = await send(
      "Target.getTargets",
      {},
      undefined,
      timeoutMs,
    );
    const hit = targetInfos.find((t) => t.targetId === targetId);
    if (!hit) throw new Error(`Target not found: ${targetId}`);
    return hit.url;
  }

  async function waitForDocumentReady(
    sessionId,
    { waitUntil = "complete", timeoutMs = defaultTimeout } = {},
  ) {
    const deadline = Date.now() + clampTimeoutMs(timeoutMs, defaultTimeout);
    const accepted =
      waitUntil === "interactive"
        ? new Set(["interactive", "complete"])
        : new Set(["complete"]);

    let loadFired = false;
    const wake = () => {
      loadFired = true;
    };
    const waiters = pageLoadWaiters.get(sessionId) ?? new Set();
    waiters.add(wake);
    pageLoadWaiters.set(sessionId, waiters);

    try {
      while (Date.now() < deadline) {
        const remaining = Math.max(50, deadline - Date.now());
        const res = await send(
          "Runtime.evaluate",
          {
            expression: "document.readyState",
            returnByValue: true,
          },
          sessionId,
          remaining,
        );
        const state = res?.result?.value;
        if (accepted.has(state) || loadFired) {
          return { readyState: String(state ?? "complete") };
        }
        const sleepMs = Math.min(
          READY_POLL_INTERVAL_MS,
          Math.max(10, deadline - Date.now()),
        );
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
      }
      throw new Error(
        `Document readiness (${waitUntil}) timed out after ${clampTimeoutMs(timeoutMs, defaultTimeout)}ms`,
      );
    } finally {
      const current = pageLoadWaiters.get(sessionId);
      if (current) {
        current.delete(wake);
        if (current.size === 0) pageLoadWaiters.delete(sessionId);
      }
    }
  }

  async function sleepUntilNextPoll(deadline) {
    const sleepMs = Math.min(
      READY_POLL_INTERVAL_MS,
      Math.max(0, deadline - Date.now()),
    );
    if (sleepMs <= 0) return false;
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
    return true;
  }

  function isFatalWaitProbeError(err) {
    const msg = String(err?.message || "");
    return (
      msg.startsWith("Invalid wait selector") ||
      msg.startsWith("Invalid URL for origin check") ||
      msg.startsWith("Refused unapproved protocol") ||
      msg.includes("not in allowedOrigins")
    );
  }

  async function probeWaitConditionOnce({
    sessionId,
    expression,
    condition,
    allowedOrigins,
    targetOrigin,
    started,
    evalRemaining,
  }) {
    const res = await send(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
      Math.max(25, evalRemaining),
    );
    const value = res?.result?.value;
    if (value?.unapprovedUrl !== undefined) {
      assertApprovedOrigin(value.unapprovedUrl, allowedOrigins);
    }
    if (value?.pendingNavigation) return null;
    if (value?.invalidSelector) {
      throw new Error(
        `Invalid wait selector ${JSON.stringify(condition.selector)}: ${value.invalidSelector}`,
      );
    }
    if (!value?.matched) return null;
    const matchedOrigin = value.url
      ? assertApprovedOrigin(value.url, allowedOrigins)
      : targetOrigin;
    return {
      origin: matchedOrigin,
      waited: {
        ...condition,
        matched: true,
        elapsedMs: Date.now() - started,
      },
    };
  }

  /**
   * Poll a read-only probe until the wait condition holds or the bounded
   * timeout elapses. Origin policy is enforced on every poll via both
   * `Target.getTargets` and the in-page probe itself so redirects to unapproved
   * origins cannot be probed, while empty / `about:blank` URLs are treated as
   * pending navigation until committed or the deadline elapses. Transient
   * evaluation errors (for example a context torn down mid-navigation) are
   * retried until the deadline.
   */
  async function waitForContent(
    targetId,
    sessionId,
    condition,
    timeoutMs,
    allowedOrigins = [],
  ) {
    const bounded = clampTimeoutMs(timeoutMs, defaultTimeout);
    const started = Date.now();
    const deadline = started + bounded;
    const expression = buildWaitForExpression(condition, allowedOrigins);
    let lastError = null;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const currentUrl = await getTargetUrl(targetId, Math.max(25, remaining));
      if (!currentUrl || currentUrl === "about:blank") {
        if (!(await sleepUntilNextPoll(deadline))) break;
        continue;
      }
      const targetOrigin = assertApprovedOrigin(currentUrl, allowedOrigins);
      const evalRemaining = deadline - Date.now();
      if (evalRemaining <= 0) break;
      try {
        const matched = await probeWaitConditionOnce({
          sessionId,
          expression,
          condition,
          allowedOrigins,
          targetOrigin,
          started,
          evalRemaining,
        });
        if (matched) return matched;
        lastError = null;
      } catch (err) {
        if (isFatalWaitProbeError(err) || !ws || ws.readyState !== 1) throw err;
        lastError = err;
      }
      if (!(await sleepUntilNextPoll(deadline))) break;
    }
    const wanted = [
      condition.selector && `selector ${JSON.stringify(condition.selector)}`,
      condition.text && `text ${JSON.stringify(condition.text)}`,
    ]
      .filter(Boolean)
      .join(" and ");
    throw new Error(
      `Timed out after ${bounded}ms waiting for ${wanted}${lastError ? ` (last error: ${lastError.message})` : ""}`,
    );
  }

  async function closeTarget(targetId, timeoutMs) {
    const wasOwned = ownedTargets.has(targetId);
    try {
      const result = await send(
        "Target.closeTarget",
        { targetId },
        undefined,
        timeoutMs,
      );
      if (result?.success !== true) {
        throw new Error(`Chrome did not close tab ${targetId}`);
      }
    } catch (err) {
      // Destruction or another successful close can arrive before this reply.
      if (wasOwned && !ownedTargets.has(targetId)) return;
      throw err;
    }
    forgetTarget(targetId);
  }

  async function closeOwnedTargets(timeoutMs = CLEANUP_TAB_TIMEOUT_MS) {
    const toClose = [...ownedTargets];
    if (toClose.length === 0) return { closed: [], failed: [] };
    const closedIds = [];
    const failed = [];
    await Promise.allSettled(
      toClose.map(async (targetId) => {
        try {
          await closeTarget(targetId, timeoutMs);
          closedIds.push(targetId);
        } catch (err) {
          failed.push({
            targetId,
            error: err?.message || String(err),
          });
        }
      }),
    );
    return { closed: closedIds, failed };
  }

  let releasePromise = null;
  let teardownPromise = null;

  /** Stop accepting work and close every owned tab. Idempotent. */
  function releaseOwnedTargets() {
    if (!releasePromise) {
      closed = true;
      releasePromise = (async () => {
        const cleanupResult =
          ws && ws.readyState === 1
            ? await closeOwnedTargets(CLEANUP_TAB_TIMEOUT_MS)
            : { closed: [], failed: [] };
        return {
          ok: true,
          closedOwnedTargets: cleanupResult.closed,
          failedOwnedTargets: cleanupResult.failed,
        };
      })();
    }
    return releasePromise;
  }

  /**
   * Close the HTTP server, unlink the socket, and close the browser
   * WebSocket. Idle keep-alive connections are closed immediately and any
   * straggler is force-closed after a short grace period, so this never waits
   * on a client's socket timeout. Idempotent.
   */
  function teardown() {
    if (!teardownPromise) {
      teardownPromise = new Promise((resolve) => {
        try {
          ws?.close();
        } catch {
          // Best-effort close during teardown.
        }
        const finish = () => {
          try {
            if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
          } catch {
            // Best-effort socket unlink during teardown.
          }
          resolve();
        };
        const server = serverRef.current;
        if (!server?.listening) {
          finish();
          return;
        }
        const forceTimer = setTimeout(
          () => server.closeAllConnections?.(),
          SHUTDOWN_FORCE_CLOSE_MS,
        );
        forceTimer.unref?.();
        server.close(() => {
          clearTimeout(forceTimer);
          finish();
        });
        server.closeIdleConnections?.();
      });
    }
    return teardownPromise;
  }

  async function shutdown() {
    const result = await releaseOwnedTargets();
    await teardown();
    return result;
  }

  function remainingMs(deadline, timeoutMs = defaultTimeout) {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`Command timed out after ${timeoutMs}ms`);
    }
    return Math.max(25, left);
  }

  async function evaluateReadOnly(sid, params, timeoutMs, label) {
    const res = await send(
      "Runtime.evaluate",
      { ...params, returnByValue: true },
      sid,
      timeoutMs,
    );
    if (res?.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          label,
      );
    }
    return res?.result?.value;
  }

  async function attachApprovedTarget(targetId, origins, deadline, timeoutMs) {
    const currentUrl = await getTargetUrl(
      targetId,
      remainingMs(deadline, timeoutMs),
    );
    const origin = assertApprovedOrigin(currentUrl, origins);
    const sid = await ensureSession(targetId, remainingMs(deadline, timeoutMs));
    return { origin, sid };
  }

  const actions = {
    ping: () => ({
      shuttingDown: closed,
      connected: Boolean(ws && ws.readyState === 1),
      ownedTargets: [...ownedTargets],
      allowedOrigins: serverAllowedOrigins,
      defaultTimeoutMs: defaultTimeout,
    }),
    // Only release tabs here; the HTTP layer tears down the server after this
    // response is flushed so the request never waits on itself.
    shutdown: () => releaseOwnedTargets(),
    async targets(_req, { timeoutMs }) {
      const { targetInfos } = await send(
        "Target.getTargets",
        {},
        undefined,
        timeoutMs,
      );
      return targetInfos
        .filter((t) => t.type === "page")
        .map((t) => ({
          targetId: t.targetId,
          title: t.title,
          url: t.url,
          owned: ownedTargets.has(t.targetId),
        }));
    },
    async open(req, { timeoutMs, deadline, allowedOrigins: origins }) {
      if (!req.url) throw new Error("open requires url");
      assertApprovedOrigin(req.url, origins);
      const waitCondition = normalizeWaitCondition(req.waitFor);
      const { targetId } = await send(
        "Target.createTarget",
        { url: req.url, background: req.background !== false },
        undefined,
        remainingMs(deadline, timeoutMs),
      );
      ownedTargets.add(targetId);
      let readyState = null;
      if (req.waitReady !== false) {
        const sid = await ensureSession(
          targetId,
          remainingMs(deadline, timeoutMs),
        );
        await ensurePageEnabled(sid, remainingMs(deadline, timeoutMs));
        const ready = await waitForDocumentReady(sid, {
          waitUntil: req.waitUntil || "complete",
          timeoutMs: remainingMs(deadline, timeoutMs),
        });
        readyState = ready.readyState;
      }
      let waited = null;
      if (waitCondition) {
        const sid = await ensureSession(
          targetId,
          remainingMs(deadline, timeoutMs),
        );
        ({ waited } = await waitForContent(
          targetId,
          sid,
          waitCondition,
          remainingMs(deadline, timeoutMs),
          origins,
        ));
      }
      return { targetId, owned: true, readyState, waited };
    },
    async close(req, { timeoutMs }) {
      const targetId = req.targetId;
      if (!targetId) throw new Error("close requires targetId");
      if (!ownedTargets.has(targetId) && req.force !== true) {
        throw new Error(
          `Refusing to close non-owned tab ${targetId}; pass force: true to close a pre-existing tab.`,
        );
      }
      await closeTarget(targetId, timeoutMs);
      return { ok: true, targetId };
    },
    cleanup_owned: (_req, { timeoutMs }) => closeOwnedTargets(timeoutMs),
    async navigate(req, { timeoutMs, deadline, allowedOrigins: origins }) {
      if (!req.targetId || !req.url) {
        throw new Error("navigate requires targetId and url");
      }
      assertApprovedOrigin(req.url, origins);
      const waitCondition = normalizeWaitCondition(req.waitFor);
      const sid = await ensureSession(
        req.targetId,
        remainingMs(deadline, timeoutMs),
      );
      await ensurePageEnabled(sid, remainingMs(deadline, timeoutMs));
      const nav = await send(
        "Page.navigate",
        { url: req.url },
        sid,
        remainingMs(deadline, timeoutMs),
      );
      if (nav?.errorText) {
        throw new Error(`Navigation failed: ${nav.errorText}`);
      }
      const ready =
        req.waitReady === false
          ? { readyState: null }
          : await waitForDocumentReady(sid, {
              waitUntil: req.waitUntil || "complete",
              timeoutMs: remainingMs(deadline, timeoutMs),
            });
      let waited = null;
      if (waitCondition) {
        ({ waited } = await waitForContent(
          req.targetId,
          sid,
          waitCondition,
          remainingMs(deadline, timeoutMs),
          origins,
        ));
      }
      return {
        ok: true,
        targetId: req.targetId,
        frameId: nav?.frameId ?? null,
        readyState: ready.readyState,
        waited,
      };
    },
    async wait_for(req, { timeoutMs, deadline, allowedOrigins: origins }) {
      const targetId = req.targetId;
      if (!targetId) throw new Error("wait_for requires targetId");
      const waitCondition = normalizeWaitCondition(req);
      if (!waitCondition) {
        throw new Error("wait_for requires selector and/or text");
      }
      const currentUrl = await getTargetUrl(
        targetId,
        remainingMs(deadline, timeoutMs),
      );
      if (currentUrl && currentUrl !== "about:blank") {
        assertApprovedOrigin(currentUrl, origins);
      }
      const sid = await ensureSession(
        targetId,
        remainingMs(deadline, timeoutMs),
      );
      const { origin, waited } = await waitForContent(
        targetId,
        sid,
        waitCondition,
        remainingMs(deadline, timeoutMs),
        origins,
      );
      return { targetId, origin, ...waited };
    },
    async extract(req, { timeoutMs, deadline, allowedOrigins: origins }) {
      const extractorName = req.extractor;
      const expression = APPROVED_READ_EXTRACTORS[extractorName];
      if (!expression) {
        throw new Error(
          `Unknown extractor ${JSON.stringify(extractorName)}. Approved extractors: ${Object.keys(APPROVED_READ_EXTRACTORS).join(", ")}.`,
        );
      }
      const targetId = req.targetId;
      if (!targetId) throw new Error("extract requires targetId");
      const { origin, sid } = await attachApprovedTarget(
        targetId,
        origins,
        deadline,
        timeoutMs,
      );
      const value = await evaluateReadOnly(
        sid,
        { expression, awaitPromise: true },
        remainingMs(deadline, timeoutMs),
        "Extractor error",
      );
      return { targetId, extractor: extractorName, origin, value };
    },
    async mhtml(req, { timeoutMs, deadline, allowedOrigins: origins }) {
      const targetId = req.targetId;
      if (!targetId) throw new Error("mhtml requires targetId");
      const { origin, sid } = await attachApprovedTarget(
        targetId,
        origins,
        deadline,
        timeoutMs,
      );
      const { data } = await send(
        "Page.captureSnapshot",
        {},
        sid,
        remainingMs(deadline, timeoutMs),
      );
      return { targetId, origin, data };
    },
    async eval(req, { timeoutMs, deadline, allowedOrigins: origins }) {
      let targetId = req.targetId;
      if (!targetId && req.urlMatch) {
        const { targetInfos } = await send(
          "Target.getTargets",
          {},
          undefined,
          remainingMs(deadline, timeoutMs),
        );
        const hit = targetInfos.find(
          (t) => t.type === "page" && t.url.includes(req.urlMatch),
        );
        if (!hit) throw new Error(`No tab matching ${req.urlMatch}`);
        targetId = hit.targetId;
      }
      if (!targetId) throw new Error("eval requires targetId or urlMatch");
      const { origin, sid } = await attachApprovedTarget(
        targetId,
        origins,
        deadline,
        timeoutMs,
      );
      const value = await evaluateReadOnly(
        sid,
        {
          expression: req.expression,
          awaitPromise: req.awaitPromise !== false,
        },
        remainingMs(deadline, timeoutMs),
        "Eval error",
      );
      return { targetId, origin, value };
    },
  };

  async function handle(reqBody) {
    const action = reqBody?.action;
    const run = Object.hasOwn(actions, action) ? actions[action] : null;
    if (!run) throw new Error(`Unknown action: ${action}`);
    if (closed && action !== "ping" && action !== "shutdown") {
      throw new Error("chrome-cdp-bridge is shutting down");
    }
    const timeoutMs = clampTimeoutMs(reqBody?.timeoutMs, defaultTimeout);
    return run(reqBody, {
      timeoutMs,
      deadline: Date.now() + timeoutMs,
      allowedOrigins: [
        ...serverAllowedOrigins,
        ...(Array.isArray(reqBody?.allowedOrigins)
          ? reqBody.allowedOrigins
          : []),
      ],
    });
  }

  await connect();
  if (!ws) throw new Error("CDP WebSocket closed before listening");
  try {
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  } catch {
    // Best-effort cleanup of a stale socket file.
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    req.setTimeout(MAX_COMMAND_TIMEOUT_MS + 5_000);
    req.on("data", (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_REQUEST_BYTES) {
        aborted = true;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ ok: false, error: "Request body exceeded 1 MiB" }),
        );
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      void (async () => {
        if (aborted) return;
        const body = Buffer.concat(chunks, bytes).toString("utf8");
        let data;
        try {
          data = body ? JSON.parse(body) : {};
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid JSON payload" }));
          return;
        }
        if (data?.action === "shutdown") {
          // Reply first, then tear down once the response is flushed. Awaiting
          // server.close() inside the request would wait on this connection.
          res.setHeader("Connection", "close");
          res.once("finish", () => setImmediate(() => void teardown()));
        }
        try {
          const result = await handle(data);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ ok: false, error: err?.message || String(err) }),
          );
        }
      })();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      try {
        fs.chmodSync(socketPath, 0o600);
        logger.log?.(`[chrome-cdp-bridge] listening on ${socketPath}`);
        serverRef.current = server;
        resolve();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
  if (!ws) {
    await teardown();
    throw new Error("CDP WebSocket closed while starting the listener");
  }

  return {
    server,
    socketPath,
    ownedTargets,
    handle,
    shutdown,
  };
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const socketPath = String(flags.socket || defaultSocketPath());
  const cdpUrl = String(flags.cdp || DEFAULT_CDP_URL);
  const timeoutMs = clampTimeoutMs(flags.timeout, DEFAULT_COMMAND_TIMEOUT_MS);

  if (!cmd || cmd === "help" || flags.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (cmd === "serve") {
    const bridge = await createBridgeServer({
      socketPath,
      cdpUrl,
      commandTimeoutMs: timeoutMs,
      allowedOrigins: flags.allowOrigins || [],
    });
    let exiting = false;
    const onSignal = () => {
      if (exiting) return;
      exiting = true;
      void bridge.shutdown().finally(() => {
        process.exit(0);
      });
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    bridge.server.once("close", () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    });
    return;
  }

  const stringFlag = (name) =>
    typeof flags[name] === "string" ? flags[name] : undefined;
  const waitFor = normalizeWaitCondition({
    selector: stringFlag("wait-selector"),
    text: stringFlag("wait-text"),
  });

  let payload;
  if (cmd === "ping" || cmd === "targets" || cmd === "shutdown") {
    payload = { action: cmd, timeoutMs };
  } else if (cmd === "cleanup-owned") {
    payload = { action: "cleanup_owned", timeoutMs };
  } else if (cmd === "open") {
    payload = {
      action: "open",
      url: positional[1],
      background: !flags.foreground,
      waitReady: !flags["no-wait"],
      ...(waitFor ? { waitFor } : {}),
      timeoutMs,
      ...(flags.allowOrigins ? { allowedOrigins: flags.allowOrigins } : {}),
    };
  } else if (cmd === "navigate") {
    payload = {
      action: "navigate",
      targetId: positional[1],
      url: positional[2],
      waitReady: !flags["no-wait"],
      ...(waitFor ? { waitFor } : {}),
      timeoutMs,
      ...(flags.allowOrigins ? { allowedOrigins: flags.allowOrigins } : {}),
    };
  } else if (cmd === "wait-for") {
    payload = {
      action: "wait_for",
      targetId: positional[1],
      selector: stringFlag("selector"),
      text: stringFlag("text"),
      timeoutMs,
      ...(flags.allowOrigins ? { allowedOrigins: flags.allowOrigins } : {}),
    };
  } else if (cmd === "extract") {
    payload = {
      action: "extract",
      targetId: positional[1],
      extractor: positional[2],
      timeoutMs,
      ...(flags.allowOrigins ? { allowedOrigins: flags.allowOrigins } : {}),
    };
  } else if (cmd === "mhtml") {
    if (!positional[2]?.endsWith(".mhtml"))
      throw new Error("mhtml requires a new .mhtml file path");
    payload = {
      action: "mhtml",
      targetId: positional[1],
      timeoutMs,
      ...(flags.allowOrigins ? { allowedOrigins: flags.allowOrigins } : {}),
    };
  } else if (cmd === "eval") {
    payload = {
      action: "eval",
      targetId: positional[1],
      expression: positional[2],
      timeoutMs,
      ...(flags.allowOrigins ? { allowedOrigins: flags.allowOrigins } : {}),
    };
  } else if (cmd === "close") {
    payload = {
      action: "close",
      targetId: positional[1],
      force: Boolean(flags.force),
      timeoutMs,
    };
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }

  const response = await callSocket(socketPath, payload, timeoutMs + 2_000);
  if (cmd === "mhtml" && response.ok) {
    const { data, ...rest } = response.result;
    // Page snapshots are private. Never overwrite an earlier one.
    fs.writeFileSync(positional[2], data, { flag: "wx", mode: 0o600 });
    response.result = { ...rest, bytes: Buffer.byteLength(data) };
  }
  console.log(JSON.stringify(response, null, 2));
  if (!response.ok) process.exit(1);
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) ===
    path.resolve(process.argv[1]);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
