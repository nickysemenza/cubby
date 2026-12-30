import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import type { SourceIdentityResolution } from "@cubby/schemas/source-occurrence-fields";

import { planSourceIdentity } from "~/domains/transaction-import/server/policy/source-identity-plan";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import {
  lockAndLoadSourceIdentity,
  loadSourceIdentityAliases,
  applySourceIdentity,
} from "./source-identity-stages";
import { decideStatement } from "./statement-decisions";

export async function resolveSourceIdentity(
  tx: DrizzleTransaction,
  observationId: SourceTransactionRecordId,
  input: SourceIdentityResolution,
  actor: ActorContext,
): Promise<{ source: string; chargeKey: string }> {
  if (input.decision === "accept_existing")
    await acquireMoneyLock(repositoryQueries(tx));
  const loaded = await lockAndLoadSourceIdentity(tx, observationId, input);
  const aliases = await loadSourceIdentityAliases(tx, loaded);
  const plan = planSourceIdentity(input, actor, loaded, aliases, new Date());
  const result = await applySourceIdentity(tx, actor, plan);
  if (input.decision === "accept_existing") {
    const db = databaseForTransaction(tx);
    await decideStatement(db, actor, {
      observationId: parseShortcodeFor(
        "sourceTransactionRecord",
        loaded.observation.shortcode,
      ),
      application: {
        action: "attach",
        transactionId: input.transactionId,
        fields: [],
        rejectedCandidateIds: [],
      },
    });
  }
  return result;
}
