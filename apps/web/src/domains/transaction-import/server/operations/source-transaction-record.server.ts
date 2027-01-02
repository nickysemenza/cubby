import {
  DEFAULT_TRIAGE_MAX_COST_MICROS,
  STATEMENT_HISTORY_APPLY_PAGE_SIZE,
} from "@cubby/schemas/statement-decision";

import {
  findSourceTransactionRecordDrift,
  getSourceTransactionRecordSummary,
  recordSourceTransactionRecords,
} from "~/domains/transaction-import/server/repo/source-transaction-record";
import { decideStatement } from "~/domains/transaction-import/server/repo/statement-decisions";
import {
  acceptStatementHistory,
  planStatementHistoryAiPrompts,
} from "~/domains/transaction-import/server/repo/statement-history";
import { startStatementHistoryDrain } from "~/domains/transaction-import/server/service/drain-statement-history";
import { sourceTransactionRecordContract } from "~/domains/transaction-import/source-transaction-record.contract";
import {
  createBankTriageJudge,
  previewFinanceDrainAiCost,
  resolveBankTriagePrompts,
} from "~/server/ai/triage-funnel";
import { createAppError } from "~/server/errors/app-error";
import { WorkDeferredError } from "~/server/errors/work-errors";
import {
  lookupEntityReferences,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

async function requireStatementHistoryMember(
  context: Pick<AuthenticatedOperationContext, "actorContext" | "currentParty">,
  message: string,
): Promise<void> {
  if (context.actorContext.runId || !(await context.currentParty()))
    throw createAppError("HOUSEHOLD_MEMBER_REQUIRED", message);
}

export const sourceTransactionRecordHandlers = implementOperationDomain(
  sourceTransactionRecordContract,
  {
    apply: async (context, input) => {
      if ("history" in input) {
        await requireStatementHistoryMember(
          context,
          "Accepting bank history requires a Member session.",
        );
        if (input.history.preview)
          return acceptStatementHistory(
            context.db,
            context.actorContext,
            input.history,
          );
        // Same two-phase fast-tier triage as drainHistory: resolve any held
        // statement-kind, P2P counterparty, or duplicate questions outside the
        // money lock so book-always uses the classifier instead of falling back
        // straight to `assumed`.
        const prompts = await planStatementHistoryAiPrompts(
          context.db,
          input.history,
          { pageSize: STATEMENT_HISTORY_APPLY_PAGE_SIZE },
        );
        const hasPrompts =
          prompts.kindSubjects.length > 0 ||
          prompts.p2pSubjects.length > 0 ||
          prompts.duplicateSubjects.length > 0;
        let effectiveBudget = {
          maxCostMicros: DEFAULT_TRIAGE_MAX_COST_MICROS,
          spentCostMicros: { value: 0 },
        };
        let preloaded: Map<string, unknown> | null = null;
        if (hasPrompts) {
          try {
            preloaded = await resolveBankTriagePrompts(
              context.db,
              prompts,
              effectiveBudget,
            );
          } catch (error) {
            if (!(error instanceof WorkDeferredError)) throw error;
            // Funding stopped new model calls; still load cached Answer rows
            // with zero paid budget so already-paid classifications apply.
            effectiveBudget = {
              maxCostMicros: 0,
              spentCostMicros: { value: 0 },
            };
            preloaded = await resolveBankTriagePrompts(
              context.db,
              prompts,
              effectiveBudget,
            );
          }
        }
        return acceptStatementHistory(
          context.db,
          context.actorContext,
          input.history,
          {
            bookAlways: true,
            pageSize: STATEMENT_HISTORY_APPLY_PAGE_SIZE,
            ...(preloaded
              ? {
                  aiTriage: {
                    judge: createBankTriageJudge(context.db, { preloaded }),
                    budget: effectiveBudget,
                  },
                }
              : {}),
          },
        );
      }
      return decideStatement(context.db, context.actorContext, input);
    },
    record: async (context, input) => {
      const result = await recordSourceTransactionRecords(
        context.db,
        input,
        context.actorContext,
      );
      if (!result.batchId) return { ...result, batchId: null };
      const imports = await lookupEntityReferences(
        context.db,
        "transactionImport",
        [result.batchId],
      );
      const retainedImport = imports.get(result.batchId);
      if (!retainedImport)
        throw new Error(
          `Retained transaction import ${result.batchId} could not be resolved`,
        );
      return { ...result, batchId: retainedImport.id };
    },
    previewDrain: async (context, input) =>
      previewFinanceDrainAiCost(context.db, {
        ...input,
        accountId: input.accountId
          ? await resolveOrThrow(
              context.db,
              "financialAccount",
              input.accountId,
            )
          : null,
      }),
    drainHistory: async (context, input) => {
      await requireStatementHistoryMember(
        context,
        "Draining bank history requires a Member session.",
      );
      return startStatementHistoryDrain(
        context.db,
        context.actorContext,
        input,
      );
    },
    summary: (context, input) =>
      getSourceTransactionRecordSummary(context.db, input.filters ?? {}),
    drift: (context, input) =>
      findSourceTransactionRecordDrift(context.db, input),
  },
);
