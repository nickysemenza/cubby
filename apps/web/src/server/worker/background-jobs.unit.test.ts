import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import {
  LIVE_SCHEDULED_JOB_KEYS,
  STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS,
} from "~/server/machinery/schedule-descriptors";

import {
  enqueueBackgroundJobs,
  parseBackgroundJobMessage,
  type BackgroundJobMessage,
} from "./background-jobs";

it("validates a refresh before publishing and preserves all jobs across queue batches", async () => {
  const batches: { body: BackgroundJobMessage; delaySeconds?: number }[][] = [];
  const jobs = Array.from({ length: 201 }, (_, index) => ({
    version: 4 as const,
    kind: "field_fill" as const,
    entity: "expense",
    recordId: String(index),
    fields: ["spendingCategoryId"],
  }));
  await withCfEnv(
    fromPartial<Env>({
      BACKGROUND_QUEUE: {
        sendBatch: async (
          entries: Iterable<{
            body: BackgroundJobMessage;
            delaySeconds?: number;
          }>,
        ) => {
          batches.push([...entries]);
        },
      },
    }),
    async () => {
      await expect(
        enqueueBackgroundJobs([...jobs, { ...jobs[0]!, recordId: "" }]),
      ).rejects.toThrow(/recordId/);
      expect(batches).toEqual([]);
      await enqueueBackgroundJobs(jobs, { delaySeconds: 60 });
      expect(batches.map((batch) => batch.length)).toEqual([100, 100, 1]);
      expect(batches.flat()).toEqual(
        jobs.map((body) => ({ body, delaySeconds: 60 })),
      );
    },
  );
});

it("accepts all live scheduled job keys and rejects event-only or unknown keys", () => {
  for (const jobKey of LIVE_SCHEDULED_JOB_KEYS) {
    expect(
      parseBackgroundJobMessage({
        version: 4,
        kind: "scheduled_job",
        jobKey,
      }),
    ).toEqual({
      version: 4,
      kind: "scheduled_job",
      jobKey,
    });
  }
  for (const eventJob of STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS) {
    expect(
      parseBackgroundJobMessage({
        version: 4,
        kind: "scheduled_job",
        jobKey: eventJob.key,
      }),
    ).toBeNull();
  }
  expect(
    parseBackgroundJobMessage({
      version: 4,
      kind: "scheduled_job",
      jobKey: "not-a-job",
    }),
  ).toBeNull();
});
