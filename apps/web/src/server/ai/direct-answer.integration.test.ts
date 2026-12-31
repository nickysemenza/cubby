import type { RunId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { getDb } from "~/server/db/helpers/core";
import { answer } from "~/server/db/schema";

import { withDirectAnswer } from "./direct-answer";

describe("withDirectAnswer", () => {
  const ctx = withTestDb();

  const spec = (feature: string) => ({
    feature,
    producer: "model" as const,
    promptVersion: "synthetic",
    policy: {},
    input: z.object({ question: z.string() }),
    output: z.object({ text: z.string() }),
  });
  const question = { question: "What is on the synthetic shelf?" };
  const storedOutputs = async (feature: string) =>
    (
      await getDb(ctx.db)
        .select()
        .from(answer)
        .where(eq(answer.feature, feature))
    ).map((row) => row.output);

  // Regression: the loser of a concurrent insert returned its own output, so
  // its caller acted on an answer no record holds.
  it("returns the stored answer to every concurrent caller", async () => {
    const both = Promise.withResolvers<void>();
    let producing = 0;
    const ask = (text: string) =>
      withDirectAnswer(
        ctx.db,
        {
          ...spec("synthetic-race"),
          produce: async () => {
            if (++producing === 2) both.resolve();
            await both.promise;
            return { output: { text } };
          },
        },
        question,
      );

    const [first, second] = await Promise.all([ask("one"), ask("two")]);

    expect(producing).toBe(2);
    expect(await storedOutputs("synthetic-race")).toEqual([first]);
    expect(second).toEqual(first);
  });

  it("supersedes a concurrent answer its caller cannot use", async () => {
    const ask = (
      text: string,
      produceFirst?: () => Promise<unknown>,
      accepts?: (output: { text: string }) => boolean,
    ) =>
      withDirectAnswer(
        ctx.db,
        {
          ...spec("synthetic-rejected-race"),
          produce: async () => {
            await produceFirst?.();
            return { output: { text } };
          },
        },
        question,
        { accepts },
      );
    const accepts = ({ text }: { text: string }) => text !== "rejected";

    expect(await ask("accepted", () => ask("rejected"), accepts)).toEqual({
      text: "accepted",
    });
    expect(await ask("never asked", undefined, accepts)).toEqual({
      text: "accepted",
    });
    const stored = await storedOutputs("synthetic-rejected-race");
    expect(stored).toHaveLength(2);
    expect(stored).toEqual(
      expect.arrayContaining([{ text: "rejected" }, { text: "accepted" }]),
    );
  });

  it("persists Answer.runId when options.runId is supplied and null otherwise", async () => {
    const runId = crypto.randomUUID() as RunId;
    await withDirectAnswer(
      ctx.db,
      {
        ...spec("synthetic-run-id-set"),
        produce: async () => ({ output: { text: "with-run" } }),
      },
      question,
      { runId },
    );
    await withDirectAnswer(
      ctx.db,
      {
        ...spec("synthetic-run-id-null"),
        produce: async () => ({ output: { text: "without-run" } }),
      },
      question,
    );

    const [withRun] = await getDb(ctx.db)
      .select({ runId: answer.runId })
      .from(answer)
      .where(eq(answer.feature, "synthetic-run-id-set"));
    const [withoutRun] = await getDb(ctx.db)
      .select({ runId: answer.runId })
      .from(answer)
      .where(eq(answer.feature, "synthetic-run-id-null"));

    expect(withRun?.runId).toBe(runId);
    expect(withoutRun?.runId).toBeNull();
  });
});
