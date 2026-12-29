import type { WorkResearchInput } from "@cubby/schemas/work-queue";

import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import {
  readWorkResearchWith,
  type AvailabilityReader,
} from "~/domains/work/server/repo/work-research";
import type { Database } from "~/server/db";

import { workQueueComposition } from "./work-queue-composition";

export async function readWorkResearch(
  db: Database,
  member: CaptureMember,
  input: WorkResearchInput,
  readActions: AvailabilityReader,
) {
  return readWorkResearchWith(
    db,
    member,
    input,
    await workQueueComposition(),
    readActions,
  );
}
