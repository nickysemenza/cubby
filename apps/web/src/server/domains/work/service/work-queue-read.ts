import type { Database } from "~/server/db";
import {
  readMemberWorkRecordsWith,
  readMemberAgentEmailRecordsWith,
  readRecordWorkQueueWith,
  readWorkQueueWith,
} from "~/server/generic/work-queue/repo/work-queue";

import { workQueueComposition } from "./work-queue-composition";

/** The household or member queue over every composed work source. */
export const readWorkQueue = async (
  db: Database,
  read: Parameters<typeof readWorkQueueWith>[2],
) => readWorkQueueWith(db, await workQueueComposition(), read);

/** Distinct human Work records and their first reasons in queue order. */
export const readMemberWorkRecords = async (
  db: Database,
  memberPartyId: Parameters<typeof readMemberWorkRecordsWith>[2],
) => readMemberWorkRecordsWith(db, await workQueueComposition(), memberPartyId);

export const readMemberAgentEmailRecords = async (
  db: Database,
  memberPartyId: Parameters<typeof readMemberAgentEmailRecordsWith>[2],
) =>
  readMemberAgentEmailRecordsWith(
    db,
    await workQueueComposition(),
    memberPartyId,
  );

/** One record's rows of the same sources and routing, evaluated live. */
export const readRecordWorkQueue = async (
  db: Database,
  read: Parameters<typeof readRecordWorkQueueWith>[2],
) => readRecordWorkQueueWith(db, await workQueueComposition(), read);
