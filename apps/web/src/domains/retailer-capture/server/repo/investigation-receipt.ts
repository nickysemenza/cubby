import {
  investigationAnchor,
  investigationExactAnchor,
} from "@cubby/schemas/browser-repair";
import { investigationReceiptQuery } from "@cubby/schemas/purchase-agent-services";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { findInvestigationConnection } from "~/domains/purchase-import/server/repo/gmail/investigation";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import {
  loadAgentMcpAuth,
  ownsPrivatePurchaseRepair,
} from "~/domains/run/server/repo/run-control";
import { INVESTIGATION_GMAIL_CANDIDATE } from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, runOperation } from "~/server/db/schema";

import type { RepairScope } from "../operations/repair-target";
import { readInvestigationTarget } from "./investigation-target";

export const storedInvestigationCandidate = z.object({
  mailboxId: z.string(),
  messageId: z.string(),
  connectionId: z.string(),
  checksum: z.string(),
  anchor: investigationAnchor.or(
    investigationReceiptQuery.or(
      investigationExactAnchor.extend({
        senderDomains: z.array(z.string()).optional(),
        ownOnly: z.literal(true).optional(),
      }),
    ),
  ),
  generation: z.string(),
  root: investigationAnchor.or(investigationReceiptQuery),
  reversal: z.boolean().optional(),
  senderDomain: z.string().nullable().optional(),
  senderKey: z.string().optional(),
  reversalOrderDigests: z.array(z.string()).optional(),
  // Search and status polling confer no access to a repair receipt.
  acquired: z
    .object({
      emailId: z.uuid(),
      shortcode: z.string(),
      orderMailId: z.uuid(),
      contentObjectKey: z.string(),
      ledgerPartyId: z.uuid(),
      actorUserId: z.string(),
      purchaseShortcode: z.string().nullable(),
      senderDomain: z.string().nullable(),
      targetRevision: z.string().optional(),
    })
    .optional(),
});

export type ReceiptRepairRun = Pick<RepairScope["loaded"], "member"> &
  Partial<Pick<RepairScope["loaded"], "run" | "input">>;

type InvestigationAnchor = z.output<typeof investigationAnchor>;

export function hasInvestigationAnchor(
  scope: { anchors: readonly InvestigationAnchor[] },
  root: z.output<typeof storedInvestigationCandidate>["root"],
) {
  return (
    root.kind === "receipt" ||
    scope.anchors.some(
      (anchor) =>
        anchor.kind === root.kind &&
        anchor.value === root.value &&
        (anchor.kind !== "merchant" ||
          (root.kind === "merchant" && anchor.date === root.date)),
    )
  );
}

export async function investigationReceiptOriginals(
  db: Database,
  { run, input, member }: ReceiptRepairRun,
  target: Pick<typeof purchase.$inferSelect, "id" | "shortcode">,
  writing: boolean,
) {
  if (
    !run?.dispatchEventId ||
    run.status !== "running" ||
    run.trigger !== "manual" ||
    input?.mode !== "repair" ||
    !("purchaseId" in input) ||
    input.purchaseId !== target.id ||
    input.purchaseShortcode !== target.shortcode ||
    !input.investigation
  )
    return [];

  const recorded = await repositoryQueries(db)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, run.id),
        eq(runOperation.kind, INVESTIGATION_GMAIL_CANDIDATE),
        eq(runOperation.state, "completed"),
        sql`${runOperation.result}->>'generation' = ${run.dispatchEventId}`,
        sql`${runOperation.result}#>>'{acquired,purchaseShortcode}' = ${target.shortcode}`,
      ),
    );
  if (!recorded.length) return [];

  const auth = await loadAgentMcpAuth(db, run.id, writing);
  if (
    !ownsPrivatePurchaseRepair(auth, member.userId) ||
    auth.ledgerPartyId !== member.ledgerPartyId ||
    auth.deletedAt ||
    auth.retiredAt ||
    auth.status !== "running" ||
    auth.dispatchEventId !== run.dispatchEventId ||
    !auth.grantId ||
    (writing &&
      !(await findActivePurchaseAgentGrant(db, member.userId, auth.grantId, {
        lock: true,
      })))
  )
    return [];
  const current = await readInvestigationTarget(
    db,
    member,
    input.investigation.target,
  );
  if (current.purchase !== target.shortcode) return [];

  const originals = [];
  for (const { result } of recorded) {
    const candidate = storedInvestigationCandidate.safeParse(result).data;
    const acquired = candidate?.acquired;
    if (
      !candidate ||
      !acquired ||
      acquired.actorUserId !== member.userId ||
      acquired.senderDomain !== current.senderDomain ||
      candidate.anchor.kind === "merchant" ||
      !hasInvestigationAnchor(current, candidate.root)
    )
      continue;
    const connection = await findInvestigationConnection(
      { db, userId: member.userId },
      candidate,
      writing,
    );
    if (connection?.ledgerPartyId === acquired.ledgerPartyId) {
      originals.push({
        ...acquired,
        checksum: candidate.checksum,
        mailboxId: candidate.mailboxId,
        messageId: candidate.messageId,
      });
    }
  }
  return originals;
}
