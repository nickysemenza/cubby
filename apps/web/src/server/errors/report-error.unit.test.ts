import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { reportServerError, withErrorReporting } from "./report-error";

const capture = () =>
  vi.fn<NonNullable<Parameters<typeof withErrorReporting>[2]>>(
    () => "sample-event",
  );

const context = { operation: "sample.update", stage: "output", batchIndex: 2 };

describe("reportServerError", () => {
  it("captures a single-line Zod summary with the original stack and issue details", () => {
    const error = z.object({ kind: z.string() }).safeParse({ kind: 42 }).error!;
    const spy = capture();

    const id = withErrorReporting(
      () => reportServerError(error, context),
      new Headers({ "cf-ray": "sample-request" }),
      spy,
    );

    expect(id).toBe("sample-event");
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "ZodError",
        message: "(sample.update · output) kind: Invalid type",
        stack: error.stack,
        cause: error,
      }),
      {
        tags: {
          request_id: "sample-request",
          operation: "sample.update",
          stage: "output",
        },
        fingerprint: ["zod-error", "sample.update", "output", "kind"],
        extra: {
          batchIndex: 2,
          zodIssues: [
            { path: "kind", code: "invalid_type", message: "Invalid type" },
          ],
        },
      },
    );
  });

  it("groups the same failing field across array indices", () => {
    const schema = z.array(z.object({ kind: z.string() }));
    const spy = capture();
    withErrorReporting(
      () => {
        for (const index of [0, 42]) {
          const input = Array.from({ length: index + 1 }, (_, i) => ({
            kind: i === index ? 42 : "valid",
          }));
          reportServerError(schema.safeParse(input).error!, context);
        }
      },
      undefined,
      spy,
    );

    expect(spy).toHaveBeenCalledTimes(2);
    for (const index of [0, 42]) {
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: `(sample.update · output) [${index}].kind: Invalid type`,
        }),
        expect.objectContaining({
          fingerprint: ["zod-error", "sample.update", "output", "[*].kind"],
        }),
      );
    }
  });

  it("counts additional issues while bounding and sanitizing attached details", () => {
    const input = "private sample value\n".repeat(30);
    const path = "🚲".repeat(200);
    const schema = z.object({
      [path]: z.string().superRefine((value, ctx) => {
        ctx.addIssue({ code: "custom", message: value });
      }),
      rows: z.array(z.number()),
    });
    const error = schema.safeParse(
      { [path]: input, rows: Array(11).fill(input) },
      { reportInput: true },
    ).error!;
    const spy = capture();

    withErrorReporting(
      () => reportServerError(error, { stage: "input" }),
      undefined,
      spy,
    );

    const [captured, captureContext] = spy.mock.calls[0]!;
    const shortenedPath = `${"🚲".repeat(119)}…`;
    expect(captured).toHaveProperty(
      "message",
      `(input) ${shortenedPath}: Validation failed (+11 more)`,
    );
    expect(captureContext).toHaveProperty("fingerprint", [
      "zod-error",
      "unknown",
      "input",
      shortenedPath,
    ]);
    expect(captureContext).toHaveProperty("extra.zodIssues", [
      { path: shortenedPath, code: "custom", message: "Validation failed" },
      ...Array.from({ length: 9 }, (_, index) => ({
        path: `rows[${index}]`,
        code: "invalid_type",
        message: "Invalid type",
      })),
    ]);
  });

  it("uses a root path and deduplicates reports by the original error reference", () => {
    const error = z.string().safeParse(false).error!;
    const original = Object.getOwnPropertyDescriptors(error);
    const spy = capture();

    const ids = withErrorReporting(
      () => [reportServerError(error), reportServerError(error)],
      undefined,
      spy,
    );

    expect(ids).toEqual(["sample-event", "sample-event"]);
    expect(spy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: "<root>: Invalid type",
        cause: error,
      }),
      expect.objectContaining({
        fingerprint: ["zod-error", "unknown", "unknown", "<root>"],
      }),
    );
    expect(spy.mock.calls[0]?.[0]).not.toBe(error);
    expect(Object.getOwnPropertyDescriptors(error)).toEqual(original);
  });

  it("passes an ordinary error through with the existing capture context", () => {
    const error = new Error("sample error");
    const spy = capture();

    withErrorReporting(() => reportServerError(error, context), undefined, spy);

    expect(spy.mock.calls[0]?.[0]).toBe(error);
    expect(spy).toHaveBeenCalledExactlyOnceWith(error, {
      tags: {
        request_id: undefined,
        operation: "sample.update",
        stage: "output",
      },
      extra: { batchIndex: 2 },
    });
  });
});
