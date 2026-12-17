import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { WorkCauseQueueInput } from "@cubby/schemas/work-queue";

import type { Database } from "~/server/db";
import {
  readRecordWorkQueueWith,
  readWorkCausesWith,
} from "~/server/generic/work-queue/repo/work-queue";

import { workQueueComposition } from "./work-queue-composition";

export const readMemberWorkCauses = async (
  db: Database,
  memberPartyId: LedgerPartyId,
  input: WorkCauseQueueInput,
) =>
  readWorkCausesWith(db, await workQueueComposition(), {
    input,
    memberPartyId,
    memberOnly: true,
    recordsOnly: true,
    pageSummary: true,
  });

/** One record's rows of the same sources and routing, evaluated live. */
export const readRecordWorkQueue = async (
  db: Database,
  read: Parameters<typeof readRecordWorkQueueWith>[2],
) => readRecordWorkQueueWith(db, await workQueueComposition(), read);
