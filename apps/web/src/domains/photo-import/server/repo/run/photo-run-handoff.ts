import type { ActorContext } from "@cubby/schemas/context";
import type { PhotoGroupProposalOrigin } from "@cubby/schemas/photo-import-run";
import { eq } from "drizzle-orm";

import { loadRunController } from "~/domains/run/server/repo/control-scope";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { isDirectMember } from "~/server/lib/member-actor";

import {
  leavePhotoTargetsForReview,
  loadRunImages,
  type LoadedRun,
} from "./run-state";

/**
 * Hand a member-paused photo Run to the external agent that is proposing its
 * groups. Call it inside the proposal transaction with the Run row locked and
 * `run.status`/`run.input` read under that lock, so a refused proposal leaves
 * the Run paused.
 *
 * The Run stops for review, so every later chunk and the member's approval
 * use the ordinary review path. Clearing the dispatch generation fences the
 * old coordinator, and the `external` processor keeps a later upload batch
 * from dispatching a new one or dropping these proposals. Saved proposals,
 * defaults, notes and ownership are untouched.
 */
export async function handOffPausedPhotoRun(
  txDb: Database,
  run: LoadedRun,
  origin: PhotoGroupProposalOrigin | null,
  actor: ActorContext | undefined,
): Promise<void> {
  const refuse = (reason: string) =>
    createAppError(
      "RUN_CONTROL_REFUSED",
      `Photo run ${run.shortcode} cannot be handed off: ${reason}`,
    );
  if (origin !== "external_agent" || !actor || !isDirectMember(actor))
    throw refuse("only a member's own Claude/Codex session can take it over");
  // Leaving `paused` is Run control, so it needs a Run controller.
  if (!(await loadRunController(txDb, actor)))
    throw refuse("this session does not belong to a household member");
  // A replayed first chunk, or a later one that repeats the flag.
  if (run.status === "needs_review") return;
  if (run.status !== "paused" || run.deletedAt)
    throw refuse(`it is ${run.deletedAt ? "deleted" : run.status}, not paused`);
  const { input } = run;
  if (
    !input?.processor ||
    input.batches.length === 0 ||
    input.batches.some((batch) => batch.state !== "sealed")
  )
    throw refuse("its photo upload is not sealed");
  const undescribed = (await loadRunImages(txDb, run.id)).ordered.filter(
    (entry) => entry.state === "pending" && !entry.descriptionReady,
  ).length;
  if (undescribed > 0)
    throw refuse(
      `${undescribed} pending photos have no description; finish or exclude them first`,
    );

  const handedOff = {
    status: "needs_review" as const,
    input: { ...input, processor: "external" as const },
    dispatchEventId: null,
    dispatchError: null,
  };
  const now = new Date();
  await leavePhotoTargetsForReview(txDb, run.id);
  await getDb(txDb)
    .update(runTable)
    .set({
      ...handedOff,
      // A leftover funding code would make the stopped Run resumable.
      failureCode: null,
      coordinatorStartedAt: null,
      auditedAt: now,
      endedAt: now,
      updatedAt: now,
    })
    .where(eq(runTable.id, run.id));
  await recordChange(txDb, { kind: "source", categories: ["run"] });
  Object.assign(run, handedOff);
}
