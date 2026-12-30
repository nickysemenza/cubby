import { BROWSER_BRIDGE_CHANNEL } from "@cubby/schemas/values/browser-bridge";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useChromeBridgeStatus } from "./chrome-bridge";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset["cubbyCaptureVersion"];
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("probes a marker installed after hydration", async () => {
  vi.useFakeTimers();
  const message = vi.spyOn(window, "postMessage").mockImplementation(() => {});
  renderHook(useChromeBridgeStatus);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(message).not.toHaveBeenCalled();
  await act(async () => {
    document.documentElement.dataset["cubbyCaptureVersion"] = "2.1.0";
  });
  expect(message).toHaveBeenCalledTimes(1);
});

it("keeps one pending ping for the installed marker and accepts its reply", async () => {
  vi.useFakeTimers();
  document.documentElement.dataset["cubbyCaptureVersion"] = "2.1.0";
  const message = vi.spyOn(window, "postMessage").mockImplementation(() => {});
  const { result } = renderHook(useChromeBridgeStatus);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(message).toHaveBeenCalledTimes(1);
  const request = message.mock.calls[0]?.[0] as { requestId: string };
  const status = { version: "2.1.0" };
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        origin: window.location.origin,
        data: {
          channel: BROWSER_BRIDGE_CHANNEL,
          direction: "ext-to-web",
          requestId: request.requestId,
          ok: true,
          data: status,
        },
      }),
    );
  });
  expect(result.current.status).toEqual(status);
});
