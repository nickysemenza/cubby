import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";

import {
  enqueueBackgroundJobs,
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
