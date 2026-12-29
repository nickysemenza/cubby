import {
  backgroundTaskSchema,
  type BackgroundTaskInput,
  type BackgroundTaskReceipt,
} from "@cubby/schemas/background-tasks";

import type { Database } from "~/server/db";
import {
  repositoryAfterCommit,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  enqueuePurchaseDiscovery,
} from "~/server/worker/background-jobs";

import { scheduleEmbeddingSync, schedulePhotoEmbeddingSync } from "./embedding";

export interface PublishOptions {
  readonly source: string;
}

/** Persist using the caller's transaction; the transport carries only a wake. */
export async function publishBackgroundTasks(
  db: Database,
  tasks: readonly BackgroundTaskInput[],
  _options: PublishOptions,
): Promise<BackgroundTaskReceipt> {
  if (!tasks.length) return { count: 0 };
  await repositoryTransactionDatabase(db, async (tx) => {
    const parsed = tasks.map((input) => backgroundTaskSchema.parse(input));
    const embeddingTasks = [
      ...new Map(
        parsed
          .filter((task) => task.kind === "entity-embedding.refresh")
          .map((task) => [`${task.entityKind}:${task.entityId}`, task]),
      ).values(),
    ];
    if (embeddingTasks.length) {
      for (let offset = 0; offset < embeddingTasks.length; offset += 200) {
        const prepared = await prepareSearchDocuments(
          tx,
          embeddingTasks.slice(offset, offset + 200),
        );
        await publishPreparedSearchDocuments(tx, prepared);
      }
      await scheduleEmbeddingSync(tx, { memberRequested: true });
      if (embeddingTasks.some((task) => task.entityKind === "image")) {
        await schedulePhotoEmbeddingSync(tx, { memberRequested: true });
      }
    }
    for (const task of parsed) {
      if (task.kind === "entity-embedding.refresh") continue;
      if (task.kind === "maintenance.purchase-discovery") {
        await repositoryAfterCommit(
          tx,
          async () => {
            await enqueuePurchaseDiscovery(task.wake);
          },
          `maintenance.purchase-discovery:${task.wake}`,
        );
        // One mailbox poll per commit, whichever wakes it carries.
        await repositoryAfterCommit(
          tx,
          async () => {
            await enqueueBackgroundJob({
              version: BACKGROUND_JOB_MESSAGE_VERSION,
              kind: "scheduled_job",
              jobKey: "mailbox-discovery",
            });
          },
          "maintenance.mailbox-discovery",
        );
        continue;
      }
      if (task.kind === "calendar-feed.mark-dirty") {
        await repositoryAfterCommit(
          tx,
          async () => {
            await enqueueBackgroundJob({
              version: BACKGROUND_JOB_MESSAGE_VERSION,
              kind: "calendar_invalidate",
              origin: task.origin,
              reason: task.reason,
            });
          },
          "calendar.invalidate",
        );
        continue;
      }
      await repositoryAfterCommit(
        tx,
        async () => {
          await enqueueBackgroundJob({
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "location_inventory",
            locationId: task.locationId,
            ...(task.runId ? { runId: task.runId } : {}),
          });
        },
        `location.inventory:${task.locationId}`,
      );
    }
  });
  return { count: tasks.length };
}

export async function publishInBackground(
  db: Database,
  tasks: readonly BackgroundTaskInput[],
  options: PublishOptions,
): Promise<void> {
  await publishBackgroundTasks(db, tasks, options);
}
