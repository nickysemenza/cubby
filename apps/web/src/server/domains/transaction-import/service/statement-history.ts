import { buildActorContext } from "@cubby/schemas/context";
import { STATEMENT_HISTORY_FAILURE_SCOPE } from "@cubby/schemas/kernel/background-work";
import { getErrorMessage } from "@cubby/shared";
import { QUIET_HOURS_END } from "@cubby/shared/client-constants";

import {
  householdLocalDate,
  householdDateTime,
  shiftPlainDate,
} from "~/lib/household-date";
import { reconcileBankTransaction } from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import { reconcilePurchaseOrder } from "~/server/domains/purchase-money/repo/reconcile-purchase-order";
import {
  CLASSIFY_HISTORY,
  historyCursor,
  acceptPage,
  finishStatementHistoryRun,
  nextHistoryOccurrence,
  publishHistoryFailures,
  historyBooking,
  readHistoryOccurrenceState,
  recoverHistoryPublications,
  remainingHistoryWork,
  resumeInterruptedHistory,
  selectNextOpenHistorySelection,
  updateStatementHistorySelection,
} from "~/server/domains/transaction-import/repo/statement-history";
import {
  runClaimedPages,
  rethrowPassPageControl,
  AskUnknownError,
  registerUnknownAskWait,
} from "~/server/kernel/api";
import { definePass, type Claim } from "~/server/kernel/declare";
import { checkPassPageTime } from "~/server/kernel/pass";
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";
import { publishWorkGap } from "~/server/kernel/work-publication";

type HistoryCursor = ReturnType<typeof historyCursor.parse>;

/** Directly reconciles one statement history occurrence via `reconcileBankTransaction` + `reconcilePurchaseOrder`. */
async function settleHistoryOccurrence(
  claim: Claim,
  cursor: HistoryCursor,
  occurrenceId: string,
): Promise<boolean> {
  checkPassPageTime(claim);
  const actor = buildActorContext(cursor.member, cursor.channel, {
    oauthClientId: cursor.client,
  });
  return claim.fenced(async (tx) => {
    const owner = await readHistoryOccurrenceState(tx, occurrenceId);

    const existingBooking = await historyBooking(tx, occurrenceId);
    let chargeId =
      existingBooking?.charge ?? owner?.acceptedTransactionId ?? null;

    if (!chargeId && owner) {
      const bankOutcome = await reconcileBankTransaction(
        tx,
        owner.currentObservationId ?? owner.id,
        { actor, skipDownstream: true },
      );
      if (
        bankOutcome.kind === "created" ||
        bankOutcome.kind === "updated" ||
        bankOutcome.kind === "attached"
      ) {
        chargeId = bankOutcome.transactionId;
      }
    }

    if (chargeId) {
      await reconcilePurchaseOrder(
        tx,
        { kind: "transaction", transactionId: chargeId },
        { actor },
      );
    }

    return true;
  });
}

export const historyPasses = [
  definePass({
    name: CLASSIFY_HISTORY,
    async run(db, _rawCursor, claim) {
      await resumeInterruptedHistory(db, { schedule: false });
      await recoverHistoryPublications(db);
      return runClaimedPages(claim, null, async () => {
        const selectionState = await selectNextOpenHistorySelection(db);
        if (selectionState.kind === "none") {
          return { done: true, cursor: null };
        }
        if (selectionState.kind === "waiting") {
          return {
            done: false,
            cursor: null,
            availableAt: selectionState.availableAt,
          };
        }
        const cursor = selectionState.cursor;
        if (cursor.stoppedError && !cursor.active) {
          await claim.fenced(async (tx) => {
            const next = { ...cursor, failureWorkPublished: true };
            if (!cursor.failureWorkPublished) {
              await publishHistoryFailures(tx, next);
            }
            await finishStatementHistoryRun(tx, cursor.selection);
            await updateStatementHistorySelection(tx, cursor.selection, next, {
              done: true,
            });
          });
          return { done: false, cursor: null };
        }
        if (cursor.after) {
          await claim.fenced(async (tx) => {
            const { after, accepted, alreadyBooked, skipped } =
              await acceptPage(
                tx,
                buildActorContext(cursor.member, cursor.channel, {
                  oauthClientId: cursor.client,
                }),
                cursor,
              );
            const next = {
              ...cursor,
              after,
              totals: { accepted, alreadyBooked, skipped },
            };
            const selectionDone = !after && !accepted;
            await updateStatementHistorySelection(tx, cursor.selection, next, {
              done: selectionDone,
            });
            if (selectionDone) {
              await finishStatementHistoryRun(tx, cursor.selection);
            }
          });
          return { done: false, cursor: null };
        }
        const now = new Date();
        const day = householdLocalDate(now);
        const tomorrow = householdDateTime(
          shiftPlainDate(day, 1),
          QUIET_HOURS_END * 60,
        );
        const morning = workAdmissionQuietHoursEnd();
        if (!cursor.active && morning)
          return { done: false, cursor: null, waitForDaylight: true };
        let id = cursor.active ?? (await nextHistoryOccurrence(db, cursor));
        if (!id) {
          const remaining = await remainingHistoryWork(db, cursor);
          if (!remaining) {
            await claim.fenced(async (tx) => {
              await updateStatementHistorySelection(
                tx,
                cursor.selection,
                cursor,
                { done: true },
              );
              await finishStatementHistoryRun(tx, cursor.selection);
            });
            return { done: false, cursor: null };
          }
          if (!remaining.booked) {
            const waitingCursor: HistoryCursor = {
              ...cursor,
              evidenceWait: true,
              evidenceWaitUntil: tomorrow.toISOString(),
            };
            await claim.fenced((tx) =>
              updateStatementHistorySelection(
                tx,
                cursor.selection,
                waitingCursor,
              ),
            );
            return { done: false, cursor: null };
          }
          id = remaining.id;
        }
        cursor.evidenceWait = false;
        delete cursor.evidenceWaitUntil;
        if (!cursor.active) {
          cursor.active = id;
          await claim.fenced((tx) =>
            updateStatementHistorySelection(tx, cursor.selection, cursor),
          );
        }
        let settled = false;
        try {
          settled = await settleHistoryOccurrence(claim, cursor, id);
          if (settled) cursor.consecutiveFailures = 0;
        } catch (error) {
          if (error instanceof AskUnknownError) {
            let settledWait = false;
            await claim.fenced(async (tx) => {
              // The waiter was attached before transport. A settlement
              // either precedes this check or wakes statement.classify-history:default.
              if (
                (await registerUnknownAskWait(tx, error.inputHash, {
                  pass: { name: CLASSIFY_HISTORY, key: cursor.selection },
                  record: { entity: "sourceTransactionRecord", id },
                })) === "settled"
              )
                settledWait = true;
            });
            if (settledWait) return { done: false, cursor: null };
            const nextSelection = await selectNextOpenHistorySelection(db);
            if (nextSelection.kind === "ready") {
              return { done: false, cursor: null };
            }
            if (nextSelection.kind === "waiting") {
              return {
                done: false,
                cursor: null,
                availableAt: nextSelection.availableAt,
              };
            }
            return { done: false, cursor: null, availableAt: null };
          }
          rethrowPassPageControl(error);
          cursor.failed = {
            ...cursor.failed,
            [id]: getErrorMessage(error),
          };
          cursor.consecutiveFailures = (cursor.consecutiveFailures ?? 0) + 1;
          if (cursor.consecutiveFailures >= 5)
            cursor.stoppedError = `Selection stopped after five consecutive row failures: ${cursor.failed[id]}`;
          settled = true;
        }
        if (!settled)
          return {
            done: false,
            cursor: null,
            availableAt: new Date(),
            waitCause: "provider_capacity",
          };
        const next: HistoryCursor = {
          ...cursor,
          drained: cursor.drained && cursor.drained > id ? cursor.drained : id,
          active: null,
          ...(cursor.stoppedError && { failureWorkPublished: true }),
        };
        const selectionDone = Boolean(cursor.stoppedError);
        await claim.fenced(async (tx) => {
          const failure = cursor.failed?.[id];
          await publishWorkGap(
            tx,
            { kind: STATEMENT_HISTORY_FAILURE_SCOPE, key: id },
            failure
              ? {
                  kind: "evidence",
                  workClass: "evidence_wait",
                  holdKind: null,
                  cause: "statementHistory.failure",
                  roster: "stable",
                  actor: "source:statement reconciliation",
                  input: failure,
                  since: now.toISOString(),
                  until: null,
                  actions: [],
                  inputHash: null,
                }
              : null,
          );
          if (next.stoppedError) {
            await publishHistoryFailures(tx, next);
            await finishStatementHistoryRun(tx, next.selection);
          }
          await updateStatementHistorySelection(tx, next.selection, next, {
            done: selectionDone,
          });
        });
        return { done: false, cursor: null };
      });
    },
  }),
];
