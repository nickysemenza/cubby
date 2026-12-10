import type { ActorContext } from "@cubby/schemas/context";
import type { RecordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";

import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { loadLiveEnrichedAccounts } from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import { planSourceIntake } from "~/server/domains/transaction-import/policy/source-intake-plan";

import {
  verifySessionStatement,
  retainSessionStatementReceipt,
} from "./source-intake-session";
import {
  prepareRows,
  lockAndLoadSourceIntake,
  applySourceIntake,
} from "./source-intake-stages";

export async function recordSourceTransactionRecords(
  db: Database,
  input: RecordSourceTransactionRecordsInput,
  actor: ActorContext,
) {
  const prepared = await prepareRows(input);
  const result = await withMoneyLock(db, async (database) =>
    withTransaction(database, async (tx) => {
      const transaction = databaseForTransaction(tx);
      const session = await verifySessionStatement(transaction, actor, input);
      const loaded = await lockAndLoadSourceIntake(tx, input, prepared);
      // Event heads persist the deterministic account match, so history
      // reads can filter by `accountId` in SQL instead of re-matching rows.
      const accounts = await loadLiveEnrichedAccounts(transaction);
      const plan = planSourceIntake(input, prepared, { ...loaded, accounts });
      if (input.dryRun) return plan.receipt;
      const receipt = await applySourceIntake(tx, actor, plan);
      if (session) await retainSessionStatementReceipt(transaction, session);
      return receipt;
    }),
  );
  const { occurrenceCodes: _occurrenceCodes, ...receipt } = result;
  return receipt;
}
