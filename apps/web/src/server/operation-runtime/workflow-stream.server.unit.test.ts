import { testUserId } from "@cubby/schemas/testing";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { publicOperationErrorSchema } from "~/lib/operation-result";
import { createDatabase } from "~/server/db/database-runtime";
import {
  withMemberFreshness,
  readMemberMarker,
  recordDatabaseWrite as recordMemberWrite,
} from "~/server/db/freshness/member-marker";
import { withErrorReporting } from "~/server/errors/report-error";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { NOOP_TRACE_SPAN } from "~/server/observability/span";
import * as operationRuntime from "~/server/operation-runtime/operation.server";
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

const recordDatabaseWrite = vi.fn(async () => undefined);
const runtime: WorkflowStreamRuntime = {
  observe: async (_definition, _observation, run) => await run(NOOP_TRACE_SPAN),
  recordDatabaseWrite,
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

describe("workflow stream freshness notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("delivers a signed session marker for commits after the last progress event", async () => {
    await withMemberFreshness(async () => {
      const response = workflowStream(
        {
          request: request(),
          input: {},
          operation: "ai.backfillLocationDescriptions",
          inputSchema: z.object({}),
          eventSchema: z.object({ n: z.number() }),
          run: async function* () {
            yield { n: 1 };
          },
        },
        { ...runtime, recordDatabaseWrite: recordMemberWrite },
      );
      const values = await collect(response);
      const last = values.at(-1);
      expect(last?.readMarker).toBeDefined();
      expect(last).toMatchObject({ ok: true, data: undefined });
      const cookie = last?.readMarker?.split(";")[0];
      if (!cookie) throw new Error("Missing final signed marker");
      const headers = new Headers({ cookie });
      // Validate outside this invocation's in-memory read-your-writes scope.
      await withMemberFreshness(async () => {
        expect((await readMemberMarker(headers, context.auth)).kind).toBe(
          "valid",
        );
      });
    });
  });

  it("notifies before progress and again during mutation stream finalization", async () => {
    let callsWhenSecondEventStarts = 0;
    const response = responseFor(
      "ai.backfillLocationDescriptions",
      async function* () {
        yield { n: 1 };
        callsWhenSecondEventStarts = recordDatabaseWrite.mock.calls.length;
        yield { n: 2 };
      },
    );

    await collect(response);

    expect(callsWhenSecondEventStarts).toBe(1);
    expect(recordDatabaseWrite).toHaveBeenCalledTimes(3);
    expect(recordDatabaseWrite).toHaveBeenNthCalledWith(
      1,
      "ai.backfillLocationDescriptions",
    );
  });

  it("notifies after a stream that committed progress and then failed", async () => {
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
    expect(recordDatabaseWrite).toHaveBeenCalledTimes(2);
  });

  it("notifies when cancellation follows committed progress", async () => {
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
      expect(recordDatabaseWrite.mock.calls.length).toBeGreaterThanOrEqual(2);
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
        ...runtime,
        observe: async () => {
          throw error;
        },
      },
    );
    await expect(collect(response)).rejects.toBe(error);
    expect(run).not.toHaveBeenCalled();
  });

  it("can be cancelled while the terminal frame's read marker resolves", async () => {
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const signed = Promise.withResolvers<void>();
    const mark = vi.spyOn(operationRuntime, "withReadMarker");
    mark.mockImplementation(async (result) => {
      preparing.resolve();
      await resume.promise;
      signed.resolve();
      return result;
    });
    try {
      const response = responseFor(
        "ai.backfillLocationDescriptions",
        async function* () {},
      );
      const reader = response.getReader();
      const read = reader.read();
      await preparing.promise;
      await reader.cancel("Synthetic cancellation during marker signing");
      await expect(read).resolves.toMatchObject({ done: true });
      resume.resolve();
      await signed.promise;
    } finally {
      resume.resolve();
      mark.mockRestore();
    }
  });
});
