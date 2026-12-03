import { buildActorContext } from "@cubby/schemas/context";
import { STATEMENT_HISTORY_FAILURE_SCOPE } from "@cubby/schemas/kernel/background-work";
import { getErrorMessage } from "@cubby/shared";
import type { GatewayFetchRequest } from "@cubby/shared/ai/gateway-request";
import { providerFor, supportedChatModelSchema } from "@cubby/shared/ai/models";
import { QUIET_HOURS_END } from "@cubby/shared/client-constants";

import {
  householdLocalDate,
  householdDateTime,
  shiftPlainDate,
} from "~/lib/household-date";
import { readAiBudget } from "~/server/ai/budget";
import { aiBudgetWindow } from "~/server/ai/budget-window";
import { admitModel, withPaidModelAuthorization } from "~/server/ai/model-asks";
import { historyFeatures } from "~/server/ai/policy/features";
import { pricedCohort } from "~/server/ai/policy/priced-cohort";
import { quoteAiChatRequestUsd } from "~/server/ai/pricing";
import type { Database } from "~/server/db";
import {
  finishStatementHistoryOffer,
  readStatementHistoryPaidAllowance,
  reserveStatementHistoryPaidSend,
  type StatementHistoryOfferHost,
} from "~/server/domains/run/repo/paid-send";
import {
  CLASSIFY_HISTORY,
  historyCursor,
  acceptPage,
  nextHistoryOccurrence,
  publishHistoryFailures,
  historyBooking,
  remainingHistoryOccurrences,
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
import { WorkDeferredError } from "~/server/kernel/work-errors";
import { publishWorkGap } from "~/server/kernel/work-publication";

function validHistoryAllowance(
  allowance: Awaited<ReturnType<typeof readStatementHistoryPaidAllowance>>,
) {
  return allowance &&
    aiBudgetWindow(new Date(allowance.approvedAt)).start.getTime() ===
      aiBudgetWindow().start.getTime()
    ? allowance.usd
    : 0;
}

function historyFundingWait(message: string) {
  return new WorkDeferredError(
    message,
    aiBudgetWindow().end,
    "ai_funding_window",
  );
}

async function reserveHistoryRequest(
  host: StatementHistoryOfferHost,
  request: GatewayFetchRequest,
  signal: AbortSignal,
  askId: string,
) {
  const model = supportedChatModelSchema.safeParse(
    (await request.query()).model,
  );
  const quote = model.success
    ? await quoteAiChatRequestUsd({
        model: model.data,
        provider: providerFor(model.data),
      })
    : null;
  const price = pricedCohort(quote?.maxCostUsd ?? null);
  if (price.kind === "unknown")
    throw historyFundingWait(
      "Waiting for a verified statement classification price.",
    );
  signal.throwIfAborted();
  const refusal = await reserveStatementHistoryPaidSend(
    host,
    askId,
    price.micros,
    async (tx, maxCostUsd, allowance) => {
      const { paid } = await readAiBudget(tx, new Date(), true);
      return (
        paid.spentUsd + maxCostUsd <=
        paid.limitUsd + validHistoryAllowance(allowance)
      );
    },
  );
  if (refusal) throw historyFundingWait(refusal);
}

/** A committed answer can expose a new input, such as support for the
 * merchant identity just returned. Every call shares the row's slot. */
async function settleScope(
  db: Database,
  scope: ScopeRef,
  claim: Claim,
  cursor: ReturnType<typeof historyCursor.parse>,
  occurrenceId: string,
) {
  for (;;) {
    checkPassPageTime(claim);
    const [result] = await inspectScopes(db, scope.kind, [scope.key]);
    const call = result!.hosted.find(({ kind }) =>
      historyFeatures.some((feature) => feature.feature === kind.feature),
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
    const host = {
      claim,
      selection: cursor.selection,
      remainingSends: async (tx: Database) =>
        (await remainingHistoryOccurrences(tx, cursor, occurrenceId)) *
        historyFeatures.length,
    };
    await withPaidModelAuthorization(
      {
        hasAllowance: async (db) =>
          validHistoryAllowance(
            await readStatementHistoryPaidAllowance(db, host.selection),
          ) > 0,
        reserve: (request, signal, askId) =>
          reserveHistoryRequest(host, request, signal, askId),
      },
      async () => {
        await admitModel(db, "fast", undefined, true);
        await withAsk(db, call.kind, call.input, {
          waitForUnknown: true,
          pass: { name: CLASSIFY_HISTORY, key: cursor.selection },
          record: { entity: "sourceOccurrence", id: occurrenceId },
        });
      },
    );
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
              publish: (tx) =>
                finishStatementHistoryOffer(tx, cursor.selection),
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
            await finishStatementHistoryOffer(tx, next.selection);
          }
          await claim.checkpoint!(tx, next);
        });
        return { done: !!cursor.stoppedError, cursor: next };
      });
    },
  }),
];
