import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type SourceTransactionRecordId,
} from "@cubby/schemas/identifiers";
import type { SourceIdentityResolution } from "@cubby/schemas/source-occurrence-fields";
import { eq } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceTransactionRecord } from "~/server/db/schema";
import { planSourceIdentity } from "~/server/domains/transaction-import/policy/source-identity-plan";
import { enterWriteTransaction } from "~/server/kernel/gate";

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
    await enterWriteTransaction(repositoryQueries(tx), {
      lane: "money",
      mode: "member",
    });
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
    await decideStatement(db, actor, {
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
  }
  return result;
}
