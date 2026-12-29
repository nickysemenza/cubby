import type { ActorContext } from "@cubby/schemas/context";
import type { RecordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";

import { loadLiveEnrichedAccounts } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  isReminderSource,
  reconcileOverdueSourceReminderInTx,
} from "~/domains/observability/server/repo/source-freshness";
import { planSourceIntake } from "~/domains/transaction-import/server/policy/source-intake-plan";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { withMoneyScope } from "~/server/db/money-lock";
import { constraintViolation } from "~/server/errors/app-error";

import {
  verifySessionStatement,
  retainSessionStatementReceipt,
} from "./source-intake-session";
import {
  prepareRows,
  lockAndLoadSourceIntake,
  applySourceIntake,
  sourceIntakeMoneyScopes,
} from "./source-intake-stages";

export async function recordSourceTransactionRecords(
  db: Database,
  input: RecordSourceTransactionRecordsInput,
  actor: ActorContext,
) {
  const prepared = await prepareRows(input);
  const { dryRun } = input;
  const intake = (database: Database) =>
    withTransaction(database, async (tx) => {
      const transaction = databaseForTransaction(tx);
      const session = await verifySessionStatement(
        transaction,
        actor,
        input,
        prepared,
      );
      const loaded = await lockAndLoadSourceIntake(tx, input, prepared, {
        lock: !dryRun,
      });
      // Event heads persist the deterministic account match, so history
      // reads can filter by `accountId` in SQL instead of re-matching rows.
      const accounts = await loadLiveEnrichedAccounts(transaction);
      const plan = planSourceIntake(input, prepared, { ...loaded, accounts });
      if (dryRun) {
        const refusal = plan.writes.find((write) => write.kind === "refuse");
        if (refusal) return constraintViolation(refusal.message);
        return plan.receipt;
      }
      const receipt = await applySourceIntake(tx, actor, plan);
      if (
        plan.writes.some((write) => write.kind === "complete_batch") &&
        isReminderSource(input.import.source)
      ) {
        await reconcileOverdueSourceReminderInTx(
          transaction,
          input.import.source,
        );
      }
      if (session) await retainSessionStatementReceipt(transaction, session);
      return receipt;
    });
  // A dry run previews without the money lock. A commit takes only its
  // source's money scope and re-reads every owner under it.
  const result = dryRun
    ? await intake(db)
    : await withMoneyScope(db, sourceIntakeMoneyScopes(input), intake);
  const { occurrenceCodes: _occurrenceCodes, ...receipt } = result;
  return receipt;
}
