import { describeErrorCauses } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db/database";
import {
  databaseBudgetExpired,
  isTransientWorkFailure,
} from "~/server/errors/work-failure";
import {
  isDerivedSink,
  preparationBatchSize,
  type DerivedComputes,
} from "~/server/generic/derived/repo/compute";
import {
  carrySnapshotHistoryIntoRestart,
  contributingCaptureTables,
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
import {
  assertSourceRevisionCommitFence,
  captureSourceRevisionFence,
  isSourceRevisionFresh,
  StaleSourceRevision,
} from "~/server/generic/derived/repo/write-capture";
import type {
  DirectPageClaim,
  DirectPageResult,
  PageJson,
} from "~/server/workflows/background-tasks/direct-page";

const diagnostic = (error: unknown) =>
  JSON.stringify(describeErrorCauses(error));

/** One bounded page. Prepared values and the next position commit under the claim together. */
export async function rebuildSnapshotPage(
  db: Database,
  computes: DerivedComputes,
  raw: PageJson | null,
  claim: DirectPageClaim,
): Promise<DirectPageResult> {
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
  // Keep the sweep moving while serving edited records with published gaps;
  // checking every 100 pages avoids repeatedly scanning tables without updatedAt indexes.
  const research =
    normal.rebuildPhase === "quality" &&
    cursor.pages > 0 &&
    cursor.pages % 100 === 0
      ? await enumerateEditedResearch(db, declarations, 25, attempted.startedAt)
      : null;
  const declaration = research?.declaration ?? (missingWorkInputs || normal);
  const compute = computes[declaration.compute];
  if (!compute)
    throw new Error(`Rebuild compute missing: ${declaration.compute}`);
  const configured = preparationBatchSize(compute);
  if (claim.retryingExhausted) {
    // Resume a repeatedly interrupted cursor on a single record.
    attempted.cursorAttempts = Math.max(
      attempted.cursorAttempts,
      3 * Math.floor(Math.log2(configured)) + 1,
    );
    await recordSnapshotCursor(db, claim, attempted);
  }
  const limit = Math.min(
    configured,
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
      const revisionFence = ids.length
        ? await captureSourceRevisionFence(
            db,
            contributingCaptureTables(declaration),
            [],
            undefined,
            { trackDrainXmin: true },
          )
        : null;
      const prepared = ids.length ? await compute.prepare(db, ids) : undefined;
      if (prepared !== undefined)
        publish = async (tx) => {
          if (
            revisionFence &&
            !(await isSourceRevisionFresh(tx, revisionFence))
          ) {
            throw new StaleSourceRevision();
          }
          const apply = (selected: readonly string[]) =>
            compute.publish(
              tx,
              selected,
              prepared,
              Math.max(0, SNAPSHOT_FOLLOW_UP_LIMIT - attempted.followUps),
              // Priority and catch-up pages publish selected records only.
              { exhaustivePass: !research && !missingWorkInputs },
            );
          const started = revisions
            ? await publishEditedResearch(tx, declaration, revisions, apply)
            : await apply(ids);
          if (revisionFence) {
            await assertSourceRevisionCommitFence(tx, revisionFence);
          }
          return started;
        };
    } else {
      const revisionFence = ids.length
        ? await captureSourceRevisionFence(
            db,
            contributingCaptureTables(declaration),
            [],
            undefined,
            { trackDrainXmin: true },
          )
        : null;
      const values = ids.length ? await compute(db, ids) : new Map();
      publish = async (tx) => {
        if (
          revisionFence &&
          !(await isSourceRevisionFresh(tx, revisionFence))
        ) {
          throw new StaleSourceRevision();
        }
        await publishRebuiltValues(
          tx,
          declaration,
          ids,
          values,
          revisionFence ? { sourceRevisionFence: revisionFence } : undefined,
        );
      };
    }
  } catch (error) {
    if (isTransientWorkFailure(error)) {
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
  const pageResult: DirectPageResult = {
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
          if (error instanceof StaleSourceRevision) {
            // Restore the complete pre-advance cursor state (including counters,
            // history, and cleanAt) and yield briefly so the next page re-reads
            // fresh state without dropping siblings or spin-looping.
            Object.assign(output, {
              ...cursor,
              target: normal.target,
              afterId: attempted.afterId,
              startedAt: attempted.startedAt,
              finishedAt: null,
              cursorAttempts: 0,
              ...(catchUp ? { workInputCatchUp: catchUp } : {}),
            });
            pageResult.done = false;
            pageResult.availableAt = new Date(Date.now() + 2_000);
            return;
          }
          if (isTransientWorkFailure(error)) throw error;
          Object.assign(output, advanced(diagnostic(error)));
        }
      }
      if (!next) await carrySnapshotHistoryIntoRestart(tx, output);
    },
  };
  return pageResult;
}
