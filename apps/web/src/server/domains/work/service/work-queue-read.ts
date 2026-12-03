import type { Database } from "~/server/db";
import {
  readRecordWorkQueueWith,
  readReviewWorkRowsWith,
  readWorkCausesWith,
} from "~/server/generic/work-queue/repo/work-queue";

import { workQueueComposition } from "./work-queue-composition";

export const readWorkCauses = async (
  db: Database,
  read: Parameters<typeof readWorkCausesWith>[2],
) => readWorkCausesWith(db, await workQueueComposition(), read);

export const readReviewWorkRows = async (
  db: Database,
  read: Parameters<typeof readReviewWorkRowsWith>[2],
) => readReviewWorkRowsWith(db, await workQueueComposition(), read);

/** One record's rows of the same sources and routing, evaluated live. */
export const readRecordWorkQueue = async (
  db: Database,
  read: Parameters<typeof readRecordWorkQueueWith>[2],
) => readRecordWorkQueueWith(db, await workQueueComposition(), read);
