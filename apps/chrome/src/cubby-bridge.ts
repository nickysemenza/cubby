/**
 * Minimal Cubby-origin content script bridge.
 *
 * Injected ONLY into configured Cubby origins (`CAPTURE_ORIGINS` and, in dev
 * builds, localhost) — never into retailer or third-party pages. Exposes the
 * installed extension version on `<html>` and relays typed `window.postMessage`
 * requests from the Cubby web app to the service worker. Never reads storage or
 * tokens directly.
 */
declare const __CUBBY_EXTENSION_VERSION__: string | undefined;

(() => {
  const BRIDGE_CHANNEL = "cubby-capture-bridge";
  const BRIDGE_PROTOCOL = 2;
  const CLEANUP_KEY = "__cubbyCaptureBridgeCleanup";

  type BridgeEnvelope = {
    channel?: unknown;
    direction?: unknown;
    requestId?: unknown;
    command?: unknown;
    payload?: unknown;
  };

  type BridgeWindow = Window & { [CLEANUP_KEY]?: () => void };

  const hostWindow = window as BridgeWindow;
  let version: string;
  try {
    version =
      typeof __CUBBY_EXTENSION_VERSION__ === "string" &&
      __CUBBY_EXTENSION_VERSION__
        ? __CUBBY_EXTENSION_VERSION__
        : chrome.runtime.getManifest().version;
    // Retire the previous listener before publishing this installation.
    hostWindow[CLEANUP_KEY]?.();
    document.documentElement.dataset["cubbyCaptureVersion"] = version;
    document.documentElement.dataset["cubbyCaptureBridgeProtocol"] =
      String(BRIDGE_PROTOCOL);
  } catch {
    return;
  }

  const isContextInvalidated = (error: unknown): boolean => {
    if (!chrome.runtime?.id) return true;
    const message = error instanceof Error ? error.message : String(error);
    return /extension context invalidated/iu.test(message);
  };

  const detach = () => {
    window.removeEventListener("message", onMessage);
    if (hostWindow[CLEANUP_KEY] !== detach) return;
    delete hostWindow[CLEANUP_KEY];
    if (document.documentElement.dataset["cubbyCaptureVersion"] === version) {
      delete document.documentElement.dataset["cubbyCaptureVersion"];
      delete document.documentElement.dataset["cubbyCaptureBridgeProtocol"];
    }
  };

  const onMessage = (event: MessageEvent) => {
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
    const command = data.command;
    const payload = data.payload;

    void (async () => {
      try {
        if (!chrome.runtime?.id) {
          detach();
          return;
        }
        const response = await chrome.runtime.sendMessage({
          type: "bridge",
          command,
          payload,
          origin: window.location.origin,
        });
        window.postMessage(
          {
            channel: BRIDGE_CHANNEL,
            direction: "ext-to-web",
            protocol: BRIDGE_PROTOCOL,
            requestId,
            ...(response && typeof response === "object"
              ? response
              : { ok: false, error: "Extension did not reply." }),
          },
          window.location.origin,
        );
      } catch (error: unknown) {
        if (isContextInvalidated(error)) {
          // Detach silently so a freshly reinjected bridge (or clean timeout)
          // handles the request without racing a stale error reply.
          detach();
          return;
        }
        window.postMessage(
          {
            channel: BRIDGE_CHANNEL,
            direction: "ext-to-web",
            protocol: BRIDGE_PROTOCOL,
            requestId,
            ok: false,
            error:
              error instanceof Error ? error.message : "Extension unavailable.",
          },
          window.location.origin,
        );
      }
    })();
  };

  hostWindow[CLEANUP_KEY] = detach;
  window.addEventListener("message", onMessage);

  // Nudge the service worker whenever a Cubby tab loads so signing into Cubby
  // in Chrome brings the extension online automatically without any clicks.
  try {
    if (chrome.runtime?.id) {
      void chrome.runtime
        .sendMessage({
          type: "bridge",
          command: "nudgeSync",
          payload: {},
          origin: window.location.origin,
        })
        .catch(() => {});
    }
  } catch {
    // Ignore if context is already shutting down.
  }
})();
