import { useEffect, useState } from "react";

const BRIDGE_CHANNEL = "cubby-capture-bridge";
const DEFAULT_TIMEOUT_MS = 10_000;
const LONG_TIMEOUT_MS = 90_000;

export type ChromeBridgeStatus = {
  installed: boolean;
  version: string | null;
  connected: boolean;
  origin: string | null;
  deviceLabel: string | null;
  memberName: string | null;
  paused: boolean;
  deniedDomains: string[];
};

export type ChromeCaptureUrlResult = {
  ok: true;
  opened?: true;
  tabId?: number;
  shortcode?: string | null;
  stage?: string;
  summary?: string;
  reviewReasons?: string[];
  attachedMediaCount?: number;
};

type BridgeReply<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; needsHuman?: boolean };

/** Whether the Cubby Capture content script marked this document on load. */
function detectedExtensionVersion(): string | null {
  if (typeof document === "undefined") return null;
  return document.documentElement.dataset["cubbyCaptureVersion"] ?? null;
}

function detectedBridgeProtocol(): number {
  if (typeof document === "undefined") return 1;
  const raw = document.documentElement.dataset["cubbyCaptureBridgeProtocol"];
  const parsed = raw ? Number.parseInt(raw, 10) : 1;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/** Sends one typed command over the same-origin `cubby-bridge` content script. */
function sendChromeBridgeCommand<T>(
  command: string,
  payload: Record<string, unknown> = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<BridgeReply<T>> {
  if (typeof window === "undefined")
    return Promise.resolve({ ok: false, error: "Not running in a browser." });
  const requestId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  return new Promise<BridgeReply<T>>((resolve) => {
    let settled = false;
    const finish = (reply: BridgeReply<T>) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(reply);
    };
    const expectedProtocol = detectedBridgeProtocol();
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin)
        return;
      const msg = event.data as Record<string, unknown> | null | undefined;
      if (
        !msg ||
        msg["channel"] !== BRIDGE_CHANNEL ||
        msg["direction"] !== "ext-to-web" ||
        msg["requestId"] !== requestId
      )
        return;
      if (expectedProtocol >= 2 && msg["protocol"] !== expectedProtocol) return;
      if (msg["ok"] === true) {
        finish({ ok: true, data: msg["data"] as T });
      } else {
        finish({
          ok: false,
          error:
            typeof msg["error"] === "string"
              ? msg["error"]
              : "Extension request failed.",
          ...(msg["needsHuman"] === true ? { needsHuman: true } : {}),
        });
      }
    };
    const timer = window.setTimeout(() => {
      finish({
        ok: false,
        error:
          "Cubby Capture extension did not respond. If it just updated, refresh this Cubby tab.",
      });
    }, timeoutMs);
    window.addEventListener("message", onMessage);
    window.postMessage(
      {
        channel: BRIDGE_CHANNEL,
        direction: "web-to-ext",
        requestId,
        command,
        payload,
      },
      window.location.origin,
    );
  });
}

function pingChromeBridge(): Promise<ChromeBridgeStatus | null> {
  if (!detectedExtensionVersion()) return Promise.resolve(null);
  return sendChromeBridgeCommand<ChromeBridgeStatus>("ping", {}, 2_500).then(
    (res) => (res.ok ? res.data : null),
  );
}

export function connectChromeBridge(connectionCode: string) {
  return sendChromeBridgeCommand<{
    connected: boolean;
    version: string;
    deviceLabel: string | null;
    memberName: string | null;
  }>("connect", { connectionCode }, 15_000);
}

export function captureUrlWithChrome(options: {
  url: string;
  destination: "auto" | "order" | "product" | "recipe";
  intent?: "save" | "enrich";
  targetProductId?: string;
  expectedOrderId?: string;
  openVisible?: boolean;
}) {
  return sendChromeBridgeCommand<ChromeCaptureUrlResult>(
    "captureUrl",
    options,
    LONG_TIMEOUT_MS,
  );
}

/** Nudge Chrome to start short-polling `/api/capture/commands/next` for active Pi Runs. */
export function wakeChromeAgentCommands() {
  if (!detectedExtensionVersion()) {
    return Promise.resolve({
      ok: false as const,
      error: "Cubby Capture extension is not detected.",
    });
  }
  return sendChromeBridgeCommand<{ polling: boolean }>(
    "wakeAgentCommands",
    {},
    5_000,
  );
}

/** React hook reporting live Cubby Capture extension status on this browser. */
export function useChromeBridgeStatus() {
  const [status, setStatus] = useState<ChromeBridgeStatus | null>(null);
  const [checked, setChecked] = useState(false);

  const refresh = () => {
    void pingChromeBridge().then((next) => {
      setStatus(next);
      setChecked(true);
    });
  };

  useEffect(() => {
    let active = true;
    const probe = () => {
      void pingChromeBridge().then((next) => {
        if (!active) return;
        setStatus(next);
        setChecked(true);
      });
    };
    probe();
    // Content script runs at document_start, but give hydration one brief retry.
    const retry = window.setTimeout(() => {
      if (active && !detectedExtensionVersion()) return;
      probe();
    }, 350);
    return () => {
      active = false;
      window.clearTimeout(retry);
    };
  }, []);

  return { status, checked, refresh };
}
