import {
  BROWSER_BRIDGE_CHANNEL,
  type BridgeCommandMap,
  type BridgeCommandName,
  type BridgeReply,
  type ChromeBridgeStatus,
  type ChromeCaptureUrlRequest,
} from "@cubby/schemas/values/browser-bridge";
import { useEffect, useState } from "react";

const LONG_TIMEOUT_MS = 90_000;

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
function sendChromeBridgeCommand<K extends BridgeCommandName>(
  command: K,
  payload: BridgeCommandMap[K]["payload"],
  timeoutMs: number,
): Promise<BridgeReply<BridgeCommandMap[K]["data"]>> {
  type T = BridgeCommandMap[K]["data"];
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
        msg["channel"] !== BROWSER_BRIDGE_CHANNEL ||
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
          ...(msg["deferred"] === true ? { deferred: true } : {}),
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
        channel: BROWSER_BRIDGE_CHANNEL,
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
  return sendChromeBridgeCommand("ping", {}, 2_500).then((res) =>
    res.ok ? res.data : null,
  );
}

export function captureUrlWithChrome(options: ChromeCaptureUrlRequest) {
  return sendChromeBridgeCommand("captureUrl", options, LONG_TIMEOUT_MS);
}

/** Nudge Chrome to start short-polling `/api/capture/commands/next` for active Pi Runs. */
export function wakeChromeAgentCommands() {
  if (!detectedExtensionVersion()) {
    return Promise.resolve({
      ok: false as const,
      error: "Cubby Capture extension is not detected.",
    });
  }
  return sendChromeBridgeCommand("wakeAgentCommands", {}, 5_000);
}

/** React hook reporting live Cubby Capture extension status on this browser. */
export function useChromeBridgeStatus() {
  const [status, setStatus] = useState<ChromeBridgeStatus | null>(null);

  useEffect(() => {
    let active = true;
    let probing = false;
    let markerRevision = 0;
    const probe = () => {
      if (probing) return;
      if (!detectedExtensionVersion()) {
        setStatus(null);
        return;
      }
      probing = true;
      const revision = markerRevision;
      void pingChromeBridge().then((nextStatus) => {
        if (!active) return;
        probing = false;
        if (revision !== markerRevision) {
          probe();
          return;
        }
        setStatus(nextStatus);
      });
    };
    const observer = new MutationObserver(() => {
      markerRevision++;
      setStatus(null);
      probe();
    });
    observer.observe(document.documentElement, {
      attributeFilter: [
        "data-cubby-capture-version",
        "data-cubby-capture-bridge-protocol",
      ],
    });
    probe();
    return () => {
      active = false;
      observer.disconnect();
    };
  }, []);

  return { status };
}
