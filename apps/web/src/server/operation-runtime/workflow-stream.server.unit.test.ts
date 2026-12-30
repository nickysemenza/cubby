import { testUserId } from "@cubby/schemas/testing";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { publicOperationErrorSchema } from "~/lib/operation-result";
import { createDatabase } from "~/server/db/database-runtime";
import { withErrorReporting } from "~/server/errors/report-error";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { NOOP_TRACE_SPAN } from "~/server/observability/span";
import type {
  AuthenticatedOperationContext,
  OperationRequest,
} from "~/server/operation-runtime/operation.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  type WorkflowStreamRuntime,
  workflowStream,
} from "./workflow-stream.server";

const database = createDatabase(() => {
  throw new Error("The workflow stream unit test must not resolve a database");
});
const context = requireActor(
  createTestRequestContext(database, {
    auth: { userId: testUserId("workflow-stream-user") },
  }),
);

const request = (): OperationRequest => ({
  principal: systemPrincipal(context, {
    channel: "browser",
    credential: "cookie",
  }),
  headers: new Headers(),
  signal: new AbortController().signal,
});

type StreamRun = (
  context: AuthenticatedOperationContext,
  input: Record<string, never>,
  signal: AbortSignal,
) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;

const runtime: WorkflowStreamRuntime = {
  observe: async (_definition, _observation, run) => await run(NOOP_TRACE_SPAN),
};

const responseFor = (
  operation: "ai.backfillLocationDescriptions",
  run: StreamRun,
) =>
  workflowStream(
    {
      request: request(),
      input: {},
      operation,
      inputSchema: z.object({}),
      eventSchema: z.object({ n: z.number() }),
      run,
    },
    runtime,
  );

const collect = async <T>(stream: ReadableStream<T>) => {
  const values: T[] = [];
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return values;
      values.push(value);
    }
  } finally {
    reader.releaseLock();
  }
};

const streamFrameSchema = z.object({
  ok: z.boolean(),
  error: publicOperationErrorSchema.optional(),
});

describe("workflow stream lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("emits progress frames followed by a data-less completion sentinel", async () => {
    const response = responseFor(
      "ai.backfillLocationDescriptions",
      async function* () {
        yield { n: 1 };
        yield { n: 2 };
      },
    );

    const values = await collect(response);

    expect(values).toEqual([
      { ok: true, data: { n: 1 } },
      { ok: true, data: { n: 2 } },
      { ok: true, data: undefined },
    ]);
  });

  it("emits a normalized failure frame when a stream fails after progress", async () => {
    const response = withErrorReporting(
      () =>
        responseFor("ai.backfillLocationDescriptions", async function* () {
          yield { n: 1 };
          throw new Error("later batch failed");
        }),
      undefined,
      () => "sample-stream-event",
    );

    const frames = (await collect(response)).map((frame) =>
      streamFrameSchema.parse(frame),
    );

    expect(frames.map((frame) => frame.ok)).toEqual([true, false]);
    expect(frames[1]?.error).toMatchObject({
      message: "later batch failed",
      diagnostics: { sentryEventId: "sample-stream-event", stage: "run" },
    });
  });

  it("aborts the workflow signal when the consumer cancels mid-stream", async () => {
    const finished = vi.fn();
    const response = responseFor(
      "ai.backfillLocationDescriptions",
      async function* (_context, _input, signal) {
        try {
          yield { n: 1 };
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
        } finally {
          finished();
        }
      },
    );
    const reader = response.getReader();

    await reader.read();
    await reader.cancel("consumer cancelled");

    await vi.waitFor(() => {
      expect(finished).toHaveBeenCalledOnce();
    });
  });

  it("errors the stream if observation fails before running the workflow", async () => {
    const error = new Error("Synthetic observation failure");
    const run = vi.fn(async function* () {
      yield { n: 1 };
    });
    const response = workflowStream(
      {
        request: request(),
        input: {},
        operation: "ai.backfillLocationDescriptions",
        inputSchema: z.object({}),
        eventSchema: z.object({ n: z.number() }),
        run,
      },
      {
        observe: async () => {
          throw error;
        },
      },
    );
    await expect(collect(response)).rejects.toBe(error);
    expect(run).not.toHaveBeenCalled();
  });
});
