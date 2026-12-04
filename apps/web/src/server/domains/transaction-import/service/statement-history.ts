import { buildActorContext } from "@cubby/schemas/context";
import { STATEMENT_HISTORY_FAILURE_SCOPE } from "@cubby/schemas/kernel/background-work";
import { getErrorMessage } from "@cubby/shared";
import { QUIET_HOURS_END } from "@cubby/shared/client-constants";

import {
  householdLocalDate,
  householdDateTime,
  shiftPlainDate,
} from "~/lib/household-date";
import { admitModel } from "~/server/ai/model-asks";
import { historyFeatures } from "~/server/ai/policy/features";
import type { Database } from "~/server/db";
import {
  CLASSIFY_HISTORY,
  historyCursor,
  acceptPage,
  finishStatementHistoryRun,
  nextHistoryOccurrence,
  publishHistoryFailures,
  historyBooking,
  remainingHistoryWork,
} from "~/server/domains/transaction-import/repo/statement-history";
import {
  definePass,
  runClaimedPages,
  inspectScopes,
  reconcileNow,
  rethrowPassPageControl,
  withAsk,
  AskUnknownError,
  registerUnknownAskWait,
  type PassResult,
  type Claim,
  type ScopeRef,
} from "~/server/kernel/api";
import { checkPassPageTime } from "~/server/kernel/pass";
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";
import { publishWorkGap } from "~/server/kernel/work-publication";

type HistoryCursor = ReturnType<typeof historyCursor.parse>;
const historyFeature = (feature: string) =>
  historyFeatures.some((item) => item.feature === feature);

/** A committed answer can expose a new input, such as support for the
 * merchant identity just returned. Every call shares the row's slot. */
async function settleScope(
  db: Database,
  scope: ScopeRef,
  claim: Claim,
  cursor: HistoryCursor,
  occurrenceId: string,
) {
  for (;;) {
    checkPassPageTime(claim);
    const [result] = await inspectScopes(db, scope.kind, [scope.key]);
    const call = result!.hosted.find(({ kind }) =>
      historyFeature(kind.feature),
    );
    if (!call) {
      // The active cursor is the continuation of this row's accepted selection.
      return claim.fenced(async (tx) => {
        // Another owner may book the charge while its hosted call is in flight.
        if (
          scope.kind === "bankEvent" &&
          (await historyBooking(tx, occurrenceId))
        )
          return true;
        const [outcome] = await reconcileNow(tx, [scope], { followUp: true });
        if (outcome?.status === "failed")
          throw new Error(outcome.error ?? "Statement reconciliation failed", {
            cause: outcome.cause,
          });
        return (
          !!outcome && (outcome.status !== "waiting" || outcome.gaps.length > 0)
        );
      });
    }
    if (!(await claim.renew())) return false;
    await admitModel(db, "fast", true);
    await withAsk(db, call.kind, call.input, {
      waitForUnknown: true,
      pass: { name: CLASSIFY_HISTORY, key: cursor.selection },
      record: { entity: "sourceOccurrence", id: occurrenceId },
    });
  }
}

export const historyPasses = [
  definePass({
    name: CLASSIFY_HISTORY,
    claimLimit: { partition: CLASSIFY_HISTORY, slots: 1 },
    run(db, cursor, claim) {
      return runClaimedPages(claim, cursor, async (raw) => {
        const cursor = historyCursor.parse(raw);
        if (cursor.stoppedError && !cursor.active)
          return { done: true, cursor };
        if (cursor.after) {
          return claim.fenced(async (tx) => {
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
            await claim.checkpoint?.(tx, next);
            return { done: !after && !accepted, cursor: next };
          });
        }
        const now = new Date();
        const day = householdLocalDate(now);
        const tomorrow = householdDateTime(
          shiftPlainDate(day, 1),
          QUIET_HOURS_END * 60,
        );
        const morning = workAdmissionQuietHoursEnd();
        if (!cursor.active && morning)
          return { done: false, cursor, waitForDaylight: true };
        let id = cursor.active ?? (await nextHistoryOccurrence(db, cursor));
        if (!id) {
          const remaining = await remainingHistoryWork(db, cursor);
          if (!remaining)
            return {
              done: true,
              cursor,
              publish: (tx) => finishStatementHistoryRun(tx, cursor.selection),
            };
          if (!remaining.booked)
            return {
              done: false,
              cursor: { ...cursor, evidenceWait: true },
              availableAt: tomorrow,
            };
          id = remaining.id;
        }
        cursor.evidenceWait = false;
        if (!cursor.active) {
          cursor.active = id;
          await claim.fenced((tx) => claim.checkpoint!(tx, cursor));
        }
        let settled = false;
        try {
          let booking = await historyBooking(db, id);
          settled =
            !!booking ||
            (await settleScope(
              db,
              { kind: "bankEvent", key: id },
              claim,
              cursor,
              id,
            ));
          if (settled && !booking) booking = await historyBooking(db, id);
          const charge = booking?.charge;
          if (charge)
            settled = await settleScope(
              db,
              { kind: "purchaseEvent", key: charge },
              claim,
              cursor,
              id,
            );
          if (settled) cursor.consecutiveFailures = 0;
        } catch (error) {
          if (error instanceof AskUnknownError) {
            const wait: PassResult = {
              cursor,
              done: false,
              availableAt: null,
              async publish(tx) {
                // The waiter was attached before transport. A settlement
                // either precedes this check or advances the Pass wake version.
                if (
                  (await registerUnknownAskWait(tx, error.inputHash, {
                    pass: { name: CLASSIFY_HISTORY, key: cursor.selection },
                    record: { entity: "sourceOccurrence", id },
                  })) === "settled"
                )
                  delete wait.availableAt;
              },
            };
            return wait;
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
            cursor,
            availableAt: new Date(),
            waitCause: "provider_capacity",
          };
        const next = {
          ...cursor,
          drained: cursor.drained && cursor.drained > id ? cursor.drained : id,
          active: null,
          ...(cursor.stoppedError && { failureWorkPublished: true }),
        };
        // Answer settlement wakes its host. Preserve progress even when that wake
        // races this Pass's settlement and increments its wake version.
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
          await claim.checkpoint!(tx, next);
        });
        return { done: !!cursor.stoppedError, cursor: next };
      });
    },
  }),
];
