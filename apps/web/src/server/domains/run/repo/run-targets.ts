import { vendorAccountId, type RunId } from "@cubby/schemas/identifiers";
import { inArray } from "drizzle-orm";

import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { getDb } from "~/server/db/helpers/core";
import { entityIdentity, vendorAccount } from "~/server/db/schema";
import type { RunTargetRow } from "~/server/domains/run/repo/purpose-lifecycle";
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
  return receipts.map((receipt) => ({
    ...receipt,
    position: receipt.position ?? null,
    vendorAccountId: receipt.vendorAccountId ?? null,
    vendorAccountCode:
      accounts.find((account) => account.id === receipt.vendorAccountId)
        ?.shortcode ?? null,
    vendorAccountLabel:
      accounts.find((account) => account.id === receipt.vendorAccountId)
        ?.label ?? null,
    sourceKind: receipt.sourceKind ?? null,
    sourceExternalKey: receipt.sourceExternalKey ?? null,
    entityCode:
      identities.find((identity) => identity.id === receipt.entityId)
        ?.shortcode ?? null,
    completedAt: receipt.completedAt ? new Date(receipt.completedAt) : null,
  }));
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

/** The authoritative roster and latest applicable outcomes used by shared Run progress. */
export function readRunProgressTargets(
  db: Database,
  run: { id: RunId; purpose: string },
) {
  return runTargets(getDb(db), run);
}
