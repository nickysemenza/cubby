import { vendorAccountId, type RunId } from "@cubby/schemas/identifiers";
import { inArray } from "drizzle-orm";

import type { RunTargetRow } from "~/domains/run/server/repo/purpose-lifecycle";
import type { DrizzleClient, DrizzleTransaction } from "~/server/db";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { entityIdentity, vendorAccount } from "~/server/db/schema";
import { runPurposeLifecycle } from "~/server/workflows/runs/run-purposes";

import { listRunTargetOutcomes } from "./run-target";

/**
 * The target outcome receipts of a Run without its own roster, with the
 * public codes its detail shows.
 */
async function receiptTargets(
  client: DrizzleClient | DrizzleTransaction,
  runId: RunId,
) {
  const receipts = await listRunTargetOutcomes(client, [runId]);
  const identities = receipts.length
    ? await client
        .select({ id: entityIdentity.id, shortcode: entityIdentity.shortcode })
        .from(entityIdentity)
        .where(
          inArray(
            entityIdentity.id,
            receipts.map((receipt) => receipt.entityId),
          ),
        )
    : [];
  const accountIds = receipts.flatMap((receipt) =>
    receipt.vendorAccountId
      ? [vendorAccountId.parse(receipt.vendorAccountId)]
      : [],
  );
  const accounts = accountIds.length
    ? await client
        .select({
          id: vendorAccount.id,
          shortcode: vendorAccount.shortcode,
          label: vendorAccountLabelSql,
        })
        .from(vendorAccount)
        .where(inArray(vendorAccount.id, accountIds))
    : [];
  const accountsById = new Map<string, (typeof accounts)[number]>(
    accounts.map((account) => [account.id, account]),
  );
  const identitiesById = new Map(
    identities.map((identity) => [identity.id, identity.shortcode]),
  );
  return receipts.map((receipt) => {
    const account = receipt.vendorAccountId
      ? accountsById.get(receipt.vendorAccountId)
      : undefined;
    return {
      ...receipt,
      position: receipt.position ?? null,
      vendorAccountId: receipt.vendorAccountId ?? null,
      vendorAccountCode: account?.shortcode ?? null,
      vendorAccountLabel: account?.label ?? null,
      sourceKind: receipt.sourceKind ?? null,
      sourceExternalKey: receipt.sourceExternalKey ?? null,
      entityCode: identitiesById.get(receipt.entityId) ?? null,
      completedAt: receipt.completedAt ? new Date(receipt.completedAt) : null,
    };
  });
}

/**
 * A Run's roster: its purpose's own targets, or its outcome receipts when the
 * purpose keeps none.
 */
export async function runTargets(
  client: DrizzleClient | DrizzleTransaction,
  run: { id: RunId; purpose: string },
): Promise<RunTargetRow[]> {
  const lifecycle = await runPurposeLifecycle(run.purpose);
  return lifecycle
    ? lifecycle.targets(client, run.id)
    : receiptTargets(client, run.id);
}
