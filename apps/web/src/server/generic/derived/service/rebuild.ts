import type { KernelJson } from "@cubby/schemas/kernel/machinery";

import {
  describeErrorCauses,
  scrubErrorMessage,
} from "~/lib/error-diagnostics";
import type { Database } from "~/server/db/database";
import {
  isDerivedSink,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import {
  carrySnapshotHistoryIntoRestart,
  recordSnapshotCursor,
  publishSnapshotPage,
  enumerateEditedResearch,
  publishEditedResearch,
  enumerateSnapshotPage,
  publishRebuiltValues,
  rebuildDeclarations,
} from "~/server/generic/derived/repo/rebuild";
import {
  SNAPSHOT_FOLLOW_UP_LIMIT,
  snapshotCursor,
  workInputPublishers,
  type SnapshotCursor,
} from "~/server/generic/derived/repo/snapshot-state";
import { passPageLimit } from "~/server/kernel/context";
import type { Claim, PassResult } from "~/server/kernel/declare";
import {
  classifyWorkFailure,
  databaseBudgetExpired,
} from "~/server/kernel/failure";

const diagnostic = (error: unknown) =>
  scrubErrorMessage(JSON.stringify(describeErrorCauses(error)));

/** One bounded page. Prepared values and the next position commit under the kernel claim together. */
export async function rebuildSnapshotPage(
  db: Database,
  computes: DerivedComputes,
  raw: KernelJson | null,
  claim: Claim,
): Promise<PassResult> {
  const declarations = rebuildDeclarations();
  const cursor = snapshotCursor(raw);
  const knownIndex = declarations.findIndex(
    (entry) => entry.target === cursor.target,
  );
  const index = Math.max(0, knownIndex);
  const normal = declarations[index];
  if (!normal) return { cursor, done: true };
  // Search can span many claims. Publish inputs for records that arrived
  // behind the facts and quality cursors before resuming search.
  const catchUp =
    normal.rebuildPhase === "search"
      ? cursor.workInputCatchUp === undefined
        ? { publisher: workInputPublishers[0], afterId: null }
        : cursor.workInputCatchUp
      : null;
  const missingWorkInputs =
    catchUp &&
    declarations.find((entry) => entry.compute === catchUp.publisher);
  const attempted: SnapshotCursor = {
    ...cursor,
    afterId: knownIndex < 0 ? null : cursor.afterId,
    target: normal.target,
    cursorAttempts: cursor.cursorAttempts + 1,
    startedAt: cursor.startedAt ?? new Date().toISOString(),
    finishedAt: null,
  };
  // Persist before preparation so an isolate death still shrinks its next page.
  await recordSnapshotCursor(db, claim, attempted);
  // Keep the sweep moving while serving edited records with published gaps.
  const research =
    normal.rebuildPhase === "quality" &&
    cursor.pages > 0 &&
    cursor.pages % 20 === 0
      ? await enumerateEditedResearch(db, declarations, 25, attempted.startedAt)
      : null;
  const declaration = research?.declaration ?? (missingWorkInputs || normal);
  const compute = computes[declaration.compute];
  if (!compute)
    throw new Error(`Rebuild compute missing: ${declaration.compute}`);
  const configured = Math.min(
    50,
    Math.max(1, compute.preparationBatchSize ?? 20),
  );
  if (claim.retryingExhausted) {
    // Resume a repeatedly interrupted cursor on a single record.
    attempted.cursorAttempts = Math.max(
      attempted.cursorAttempts,
      3 * Math.floor(Math.log2(configured)) + 1,
    );
    await recordSnapshotCursor(db, claim, attempted);
  }
  const limit = Math.min(
    passPageLimit(configured),
    Math.max(
      1,
      Math.floor(
        configured / 2 ** Math.floor((attempted.cursorAttempts - 1) / 3),
      ),
    ),
  );
  const recordPageRetry = (error: unknown) =>
    recordSnapshotCursor(db, claim, {
      ...attempted,
      ...(limit === 1 && databaseBudgetExpired(error)
        ? { error: diagnostic(error) }
        : { cursorAttempts: cursor.cursorAttempts }),
    });
  const revisions = research?.revisions.slice(0, limit);
  const ids = revisions
    ? revisions.map((row) => row.id)
    : await enumerateSnapshotPage(
        db,
        declaration,
        missingWorkInputs ? (catchUp?.afterId ?? null) : attempted.afterId,
        limit,
        missingWorkInputs ? (attempted.startedAt ?? undefined) : undefined,
      ).catch(async (error: unknown) => {
        if (databaseBudgetExpired(error)) await recordPageRetry(error);
        throw error;
      });
  const last = ids.at(-1);
  const following = declarations[index + 1];
  const next =
    missingWorkInputs || research
      ? { target: normal.target, afterId: attempted.afterId }
      : ids.length === limit && last
        ? { target: declaration.target, afterId: last }
        : following
          ? { target: following.target, afterId: null }
          : null;
  const nextPublisher = catchUp
    ? workInputPublishers[workInputPublishers.indexOf(catchUp.publisher) + 1]
    : undefined;
  const nextWorkInput =
    missingWorkInputs && catchUp && ids.length === limit && last
      ? { ...catchUp, afterId: last }
      : nextPublisher
        ? { publisher: nextPublisher, afterId: null }
        : null;
  const advanced = (problem?: string): SnapshotCursor => {
    const now = new Date().toISOString();
    const failures = attempted.passFailures + (problem ? 1 : 0);
    const result: SnapshotCursor = {
      ...attempted,
      target: next?.target ?? null,
      afterId: next?.afterId ?? null,
      ...(catchUp ? { workInputCatchUp: nextWorkInput } : {}),
      cursorAttempts: 0,
      pages: attempted.pages + 1,
      processedRecords: attempted.processedRecords + ids.length,
      failedPages: attempted.failedPages + (problem ? 1 : 0),
      passFailures: failures,
      failures: !next && !failures ? 0 : attempted.failures + (problem ? 1 : 0),
      error: problem
        ? `${problem}${attempted.error ? `: ${attempted.error}` : ""}`
        : !next && !failures
          ? null
          : attempted.error,
      lastMovementAt: now,
      cleanAt: !next && !failures ? now : attempted.cleanAt,
    };
    if (!next) {
      result.finishedAt = now;
      const durationMs = Math.max(
        0,
        Date.now() - new Date(result.startedAt ?? now).getTime(),
      );
      result.durationsMs = [...result.durationsMs, durationMs].slice(-3);
      result.history = [
        ...result.history,
        {
          startedAt: result.startedAt ?? now,
          finishedAt: now,
          durationMs,
          pages: result.pages,
          processedRecords: result.processedRecords,
          failedPages: result.failedPages,
        },
      ].slice(-3);
    }
    return result;
  };
  let publish: (tx: Database) => Promise<number | void> = async () => {};
  let problem: string | undefined;
  try {
    if (
      ids.length &&
      attempted.cursorAttempts > 3 * (Math.floor(Math.log2(configured)) + 1)
    )
      problem = `Rebuild skipped one record after repeated database budget failures or interrupted claims: ${declaration.target}`;
    else if (isDerivedSink(compute)) {
      const prepared = ids.length ? await compute.prepare(db, ids) : undefined;
      if (prepared !== undefined)
        publish = (tx) => {
          const apply = (selected: readonly string[]) =>
            compute.publish(
              tx,
              selected,
              prepared,
              Math.max(0, SNAPSHOT_FOLLOW_UP_LIMIT - attempted.followUps),
            );
          return revisions
            ? publishEditedResearch(tx, declaration, revisions, apply)
            : apply(ids);
        };
    } else {
      const values = ids.length ? await compute(db, ids) : new Map();
      publish = (tx) => publishRebuiltValues(tx, declaration, ids, values);
    }
  } catch (error) {
    if (classifyWorkFailure(error).kind === "transient") {
      if (databaseBudgetExpired(error)) await recordPageRetry(error);
      else
        await recordSnapshotCursor(db, claim, {
          ...attempted,
          error: diagnostic(error),
        });
      throw error;
    }
    problem = diagnostic(error);
  }
  const output = advanced(problem);
  return {
    cursor: output,
    done: next === null,
    onPublicationRetry: recordPageRetry,
    async publish(tx) {
      if (!problem) {
        try {
          // A failed sink rolls back its page and effects; later populations still progress.
          const started = await publishSnapshotPage(tx, publish);
          output.followUps += started ?? 0;
        } catch (error) {
          if (classifyWorkFailure(error).kind === "transient") throw error;
          Object.assign(output, advanced(diagnostic(error)));
        }
      }
      if (!next) await carrySnapshotHistoryIntoRestart(tx, output);
    },
  };
}
