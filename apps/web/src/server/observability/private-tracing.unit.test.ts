import { expect, it, vi } from "vitest";

import { withTrace, withoutTraceErrorDetails } from "./tracing";

const attribute = vi.hoisted(() => vi.fn());
vi.mock("@sentry/tanstackstart-react", () => {
  const span = { isRecording: () => true, setAttribute: attribute };
  return {
    getActiveSpan: () => span,
    startSpan: (_options: unknown, fn: (value: typeof span) => unknown) =>
      fn(span),
  };
});

it("omits receipt insert parameters in nested spans without hiding unrelated failures", async () => {
  const failure = new Error(
    "Failed query: insert into receipt params: private-note",
  );
  const insert = () =>
    withTrace("db.transaction", () =>
      withTrace("db.insert", async () => {
        throw failure;
      }),
    );
  await expect(withoutTraceErrorDetails(insert)).rejects.toBe(failure);
  expect(attribute).toHaveBeenCalledWith("error.type", "PrivateError");
  expect(JSON.stringify(attribute.mock.calls)).not.toContain("private-note");
  await expect(insert()).rejects.toBe(failure);
  expect(attribute).toHaveBeenCalledWith("error.message", failure.message);
});
