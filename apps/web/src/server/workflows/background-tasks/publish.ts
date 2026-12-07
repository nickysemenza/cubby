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
import { scheduleMachineryPass } from "~/server/kernel/api";
import { scheduleMachineryPassRpc } from "~/server/machinery/client";

import { MAILBOX_DISCOVERY_PASS, PURCHASE_DISCOVERY_PASS } from "../pass-names";
import { scheduleEmbeddingSync, schedulePhotoEmbeddingSync } from "./embedding";
import type { PublishOptions } from "./wake-transport";

export type { PublishOptions } from "./wake-transport";

/** Persist using the caller's transaction; the transport carries only a wake. */
export async function publishBackgroundTasks(
  db: Database,
  tasks: readonly BackgroundTaskInput[],
  options: PublishOptions,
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
        if (await scheduleMachineryPass(tx, PURCHASE_DISCOVERY_PASS))
          await scheduleMachineryPass(tx, MAILBOX_DISCOVERY_PASS);
        continue;
      }
      if (task.kind === "calendar-feed.mark-dirty") {
        await repositoryAfterCommit(
          tx,
          async () => {
            await scheduleMachineryPassRpc({
              name: "calendar.invalidate",
              key: task.origin,
              cursor: { origin: task.origin, reason: task.reason },
              routine: false,
              ephemeral: true,
            });
          },
          "calendar.invalidate",
        );
        continue;
      }
      await scheduleMachineryPass(tx, "location.inventory", {
        key: task.locationId,
        memberRequested: true,
        cursor: {
          locationId: task.locationId,
          ...(task.runId ? { runId: task.runId } : {}),
        },
      });
    }
  });
  void options;
  return { count: tasks.length };
}

export async function publishInBackground(
  db: Database,
  tasks: readonly BackgroundTaskInput[],
  options: PublishOptions,
): Promise<void> {
  await publishBackgroundTasks(db, tasks, options);
}
