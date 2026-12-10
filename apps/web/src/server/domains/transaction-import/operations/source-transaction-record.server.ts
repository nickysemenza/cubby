import { sourceTransactionRecordContract } from "~/contracts/source-transaction-record.contract";
import { previewFinanceDrainAiCost } from "~/server/ai/triage-funnel";
import {
  findSourceTransactionRecordDrift,
  getSourceTransactionRecordSummary,
  recordSourceTransactionRecords,
} from "~/server/domains/transaction-import/repo/source-transaction-record";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { acceptStatementHistory } from "~/server/domains/transaction-import/repo/statement-history";
import { startStatementHistoryDrain } from "~/server/domains/transaction-import/service/drain-statement-history";
import { createAppError } from "~/server/errors/app-error";
import {
  lookupEntityReferences,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
export const sourceTransactionRecordHandlers = implementOperationDomain(
  sourceTransactionRecordContract,
  {
    apply: async (context, input) => {
      if ("history" in input) {
        if (context.actorContext.runId || !(await context.currentParty()))
          throw createAppError(
            "HOUSEHOLD_MEMBER_REQUIRED",
            "Accepting bank history requires a Member session.",
          );
        // A real apply books every row (book-always); a preview writes nothing.
        return acceptStatementHistory(
          context.db,
          context.actorContext,
          input.history,
          input.history.preview ? {} : { bookAlways: true },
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
      if (context.actorContext.runId || !(await context.currentParty()))
        throw createAppError(
          "HOUSEHOLD_MEMBER_REQUIRED",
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
