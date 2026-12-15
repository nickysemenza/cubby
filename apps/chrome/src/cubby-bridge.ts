/**
 * Minimal Cubby-origin content script bridge.
 *
 * Injected ONLY into configured Cubby origins (`CAPTURE_ORIGINS` and, in dev
 * builds, localhost) — never into retailer or third-party pages. Exposes the
 * installed extension version on `<html>` and relays typed `window.postMessage`
 * requests from the Cubby web app to the service worker. Never reads storage or
 * tokens directly.
 */
const BRIDGE_CHANNEL = "cubby-capture-bridge";

try {
  const version = chrome.runtime.getManifest().version;
  document.documentElement.dataset["cubbyCaptureVersion"] = version;
} catch {
  // Ignore if DOM isn't ready yet.
}

type BridgeEnvelope = {
  channel?: unknown;
  direction?: unknown;
  requestId?: unknown;
  command?: unknown;
  payload?: unknown;
};

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window || event.origin !== window.location.origin)
    return;
  const data = event.data as BridgeEnvelope | null | undefined;
  if (
    !data ||
    data.channel !== BRIDGE_CHANNEL ||
    data.direction !== "web-to-ext" ||
    typeof data.requestId !== "string" ||
    typeof data.command !== "string"
  )
    return;

  const requestId = data.requestId;
  void chrome.runtime
    .sendMessage({
      type: "bridge",
      command: data.command,
      payload: data.payload,
      origin: window.location.origin,
    })
    .then(
      (response) => {
        window.postMessage(
          {
            channel: BRIDGE_CHANNEL,
            direction: "ext-to-web",
            requestId,
            ...(response && typeof response === "object"
              ? response
              : { ok: false, error: "Extension did not reply." }),
          },
          window.location.origin,
        );
      },
      (error: unknown) => {
        window.postMessage(
          {
            channel: BRIDGE_CHANNEL,
            direction: "ext-to-web",
            requestId,
            ok: false,
            error:
              error instanceof Error ? error.message : "Extension unavailable.",
          },
          window.location.origin,
        );
      },
    );
});
