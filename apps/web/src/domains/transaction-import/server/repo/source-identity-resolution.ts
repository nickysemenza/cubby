import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import type { SourceIdentityResolution } from "@cubby/schemas/source-occurrence-fields";
import { eq } from "drizzle-orm";

import { planSourceIdentity } from "~/domains/transaction-import/server/policy/source-identity-plan";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceTransactionRecord } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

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
    const [observation] = await repositoryQueries(db)
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, observationId));
    const outcome = await decideStatement(db, actor, {
      observationId: parseShortcodeFor(
        "sourceTransactionRecord",
        observation!.shortcode,
      ),
      application: {
        action: "attach",
        transactionId: input.transactionId,
        fields: [],
        rejectedCandidateIds: [],
      },
    });
    if (outcome.status !== "applied") {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        outcome.gaps[0] ??
          "Could not attach this statement observation to the selected transaction.",
      );
    }
  }
  return result;
}
