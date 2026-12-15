import { NOOP_TRACE_SPAN } from "@cubby/worker-tracing";
import { expect, it, vi } from "vite-plus/test";

import {
  recordSpanErrorDetails,
  withTrace,
  withoutTraceErrorDetails,
} from "./tracing";

it("omits receipt parameters in nested spans without hiding unrelated failures", async () => {
  const failure = new Error(
    "Failed query: insert into receipt params: private-note",
  );
  const span = { ...NOOP_TRACE_SPAN, isRecording: true, setAttribute: vi.fn() };
  const insert = () =>
    withTrace("db.transaction", async () => {
      try {
        await withTrace("db.insert", async () => {
          throw failure;
        });
      } catch (error) {
        recordSpanErrorDetails(span, error);
        throw error;
      }
    });
  await expect(withoutTraceErrorDetails(insert)).rejects.toBe(failure);
  expect(span.setAttribute).not.toHaveBeenCalled();
  await expect(insert()).rejects.toBe(failure);
  expect(span.setAttribute).toHaveBeenCalledWith(
    "error.message",
    failure.message,
  );
});
