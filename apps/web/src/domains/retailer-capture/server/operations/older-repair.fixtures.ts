import {
  browserRepairApplySummary,
  browserRepairProposalPayload,
  type BrowserRepairAction,
  type BrowserRepairProposalStatus,
  type BrowserRepairUndoRecord,
} from "@cubby/schemas/browser-repair";

import type { Database } from "~/server/db";
import { browserRepairProposal } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { run } from "~/server/db/schema";

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** One change of a repair Run from before Runs only reported findings, and
 * what its writer recorded to take it back. */
export type OlderChange = Without<
  BrowserRepairAction,
  "id" | "label" | "rationale"
> & { undo: Omit<BrowserRepairUndoRecord, "reversible" | "kind"> };

/** Store a report whose changes were applied. Nothing writes these today, so
 * the caller makes the changes themselves. */
export async function storeOlderRepair(
  db: Database,
  owned: Pick<
    typeof run.$inferSelect,
    "id" | "dispatchEventId" | "actorUserId" | "ledgerPartyId"
  >,
  target: Pick<
    typeof browserRepairProposal.$inferInsert,
    "purchaseId" | "productId" | "vendorAccountId"
  >,
  changes: OlderChange[],
  status: BrowserRepairProposalStatus = "applied",
) {
  const id = crypto.randomUUID();
  const named = changes.map(({ undo, ...action }, index) => ({
    undo,
    action: {
      ...action,
      id: `change-${index}`,
      label: "Older change",
      rationale: "Synthetic evidence",
    },
  }));
  await repositoryQueries(db)
    .insert(browserRepairProposal)
    .values({
      id,
      runId: owned.id,
      ...target,
      ledgerPartyId: owned.ledgerPartyId!,
      userId: owned.actorUserId,
      generation: owned.dispatchEventId ?? "older",
      piTaskId: "older",
      status,
      proposal: browserRepairProposalPayload.parse({
        summary: "Older repair",
        findings: [],
        actions: named.map(({ action }) => action),
      }),
      proposalHash: "a".repeat(64),
      applyResult: browserRepairApplySummary.parse({
        appliedCount: named.length,
        skippedCount: 0,
        failedCount: 0,
        outcomes: named.map(({ action, undo }, appliedOrder) => ({
          actionId: action.id,
          kind: action.kind,
          status: "applied",
          detail: "Applied",
          decisionSource: "member",
          appliedOrder,
          undo: { ...undo, reversible: true, kind: action.kind },
        })),
      }),
    });
  return id;
}
