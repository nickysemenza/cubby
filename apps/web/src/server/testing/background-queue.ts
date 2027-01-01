import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  backgroundTaskMessageSchema,
  type BackgroundTaskMessage,
} from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";

import { setCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
import {
  parseBackgroundJobMessage,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";
import { withDirectRunExecution } from "~/server/workflows/runs/run-step-executor";

export {
  drainDerivedRefreshFrontier,
  drainRecipeRefreshJobs,
  drainStoredDerived,
} from "~/server/testing/derived-refresh";

/** Direct v4 BACKGROUND_QUEUE capture and deterministic drain for tests (ADR 0036). */
export function captureBackgroundQueue() {
  const messages: (BackgroundTaskMessage | BackgroundJobMessage)[] = [];
  const fieldFills: Extract<BackgroundJobMessage, { kind: "field_fill" }>[] =
    [];
  const freshness = new DatabaseFreshnessFake();
  const enqueueOne = (body: unknown) => {
    const v4 = parseBackgroundJobMessage(body);
    if (v4) {
      messages.push(v4);
      return;
    }
    const legacy = backgroundTaskMessageSchema.safeParse(body);
    if (legacy.success) messages.push(legacy.data);
  };
  setCfEnv(
    fromPartial<Env>({
      BACKGROUND_QUEUE: {
        send: async (body: unknown) => {
          enqueueOne(body);
        },
        sendBatch: async (batch: Iterable<{ body: unknown }>) => {
          for (const { body } of batch) enqueueOne(body);
        },
      },
      DB_FRESHNESS: freshness.namespace,
    }),
  );
  const runSteps = (runId: string) =>
    messages
      .map(parseBackgroundJobMessage)
      .filter(
        (message) => message?.kind === "run_step" && message.runId === runId,
      );
  return {
    messages,
    fieldFills,
    freshness,
    runSteps,
    runStep(runId: string) {
      const steps = runSteps(runId);
      const [step] = steps;
      if (steps.length !== 1 || step?.kind !== "run_step")
        throw new Error(
          `Expected one captured Run step, found ${steps.length}`,
        );
      return step;
    },
    async drain(
      db: Database,
      options: { maxTasks?: number } = {},
    ): Promise<number> {
      const limit = options.maxTasks ?? 200;
      let total = 0;
      while (messages.length > 0 && total < limit) {
        const next = messages.shift();
        const v4 = parseBackgroundJobMessage(next);
        if (!v4) continue;
        // Derived-data tests share the queue with provider work. Capture those
        // requests for assertions without spending a drain step or calling AI.
        if (v4.kind === "field_fill") {
          fieldFills.push(v4);
          continue;
        }
        await executeBackgroundJobV4(db, v4);
        total += 1;
      }
      return total;
    },
    restore: () => setCfEnv(undefined),
  };
}

export async function withTestRunExecution<T>(
  db: Database,
  runId: string,
  work: (generation: number) => Promise<T>,
  options: {
    generation?: number;
    attempts?: number;
    isCancelled?: () => boolean;
  } = {},
): Promise<T> {
  const rows = (
    await repositoryQueries(db).execute<{
      attempt: number | null;
    }>(
      sql`SELECT (progress->>'attempt')::int AS attempt FROM "Run" WHERE id = ${runId}::uuid`,
    )
  ).rows;
  const row = rows[0];
  const generation = options.generation ?? Math.max(1, row?.attempt ?? 1);
  if (row && row.attempt === null) {
    await repositoryQueries(db).execute(
      sql`UPDATE "Run" SET progress = coalesce(progress, '{}'::jsonb) || jsonb_build_object('attempt', ${generation}::int) WHERE id = ${runId}::uuid`,
    );
  }
  return withDirectRunExecution(
    db,
    parseEntityId("run", runId),
    generation,
    () => work(generation),
    {
      isCancelled: options.isCancelled,
      recovered: (options.attempts ?? 0) > 0,
    },
  );
}
