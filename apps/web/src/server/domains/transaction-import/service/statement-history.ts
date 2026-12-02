import { buildActorContext } from "@cubby/schemas/context";
import { getErrorMessage } from "@cubby/shared";
import {
  HISTORY_ROWS_PER_DAY,
  QUIET_HOURS_END,
} from "@cubby/shared/client-constants";

import {
  quietHoursEnd,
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
  nextHistoryOccurrence,
  historyTransaction,
  historyDayUsage,
  remainingHistoryWork,
} from "~/server/domains/transaction-import/repo/statement-history";
import {
  definePass,
  runClaimedPages,
  inspectScopes,
  reconcileNow,
  rethrowPassPageControl,
  withAsk,
  type Claim,
  type ScopeRef,
} from "~/server/kernel/api";

/** A committed answer can expose a new input, such as support for the
 * merchant identity just returned. Every call shares the row's slot. */
async function settleScope(
  db: Database,
  scope: ScopeRef,
  claim: Claim,
  selection: string,
) {
  for (;;) {
    const [result] = await inspectScopes(db, scope.kind, [scope.key]);
    const call = result!.hosted.find(({ kind }) =>
      historyFeatures.some((feature) => feature.feature === kind.feature),
    );
    if (!call) {
      // The active cursor is the continuation of this row's accepted selection.
      const [outcome] = await claim.fenced((tx) =>
        reconcileNow(tx, [scope], { followUp: true }),
      );
      if (outcome?.status === "failed") {
        throw new Error(outcome.error ?? "Statement reconciliation failed", {
          cause: outcome.cause,
        });
      }
      return (
        !!outcome && (outcome.status !== "waiting" || outcome.gaps.length > 0)
      );
    }
    if (!(await claim.renew())) return false;
    await admitModel(db, "fast", undefined, true);
    await withAsk(db, call.kind, call.input, {
      pass: { name: CLASSIFY_HISTORY, key: selection },
    });
  }
}

export const historyPasses = [
  definePass({
    name: CLASSIFY_HISTORY,
    gate: "queued",
    claimLimit: { partition: CLASSIFY_HISTORY, slots: 1 },
    run(db, cursor, claim) {
      return runClaimedPages(claim, cursor, async (raw) => {
        const cursor = historyCursor.parse(raw);
        if (cursor.stoppedError) return { done: true, cursor };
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
        const morning = quietHoursEnd();
        if (!cursor.active && morning)
          return { done: false, cursor, availableAt: morning };
        let id = cursor.active ?? (await nextHistoryOccurrence(db, cursor));
        if (!id) {
          const remaining = await remainingHistoryWork(db, cursor);
          if (!remaining) return { done: true, cursor };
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
          if ((await historyDayUsage(db, day)) >= HISTORY_ROWS_PER_DAY)
            return { done: false, cursor, availableAt: tomorrow };
          cursor.used = cursor.day === day ? cursor.used + 1 : 1;
          cursor.day = day;
          cursor.active = id;
          await claim.fenced((tx) => claim.checkpoint!(tx, cursor));
        }
        let settled = false;
        try {
          settled = await settleScope(
            db,
            { kind: "bankEvent", key: id },
            claim,
            cursor.selection,
          );
          const charge = settled && (await historyTransaction(db, id));
          if (charge)
            settled = await settleScope(
              db,
              { kind: "purchaseEvent", key: charge },
              claim,
              cursor.selection,
            );
          if (settled) cursor.consecutiveFailures = 0;
        } catch (error) {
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
        };
        // Answer settlement wakes its host. Preserve progress even when that wake
        // races this Pass's settlement and increments its wake version.
        await claim.fenced((tx) => claim.checkpoint!(tx, next));
        return { done: !!cursor.stoppedError, cursor: next };
      });
    },
  }),
];
