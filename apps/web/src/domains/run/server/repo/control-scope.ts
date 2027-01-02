/** Run lifecycle authority does not require a purchase-agent execution session. */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { runShortcode } from "@cubby/schemas/purchase-import";
import {
  isExecutedRunPurpose,
  mailResearchRunInput,
  runPurpose,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import { and, eq, sql, type SQLWrapper } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, run, user } from "~/server/db/schema";
import { isDirectMember } from "~/server/lib/member-actor";

import { runPurposePolicy } from "./purpose-policy-rules";

/**
 * Whether the viewer may control a Workflow Run. Pass the `ActorContext` to ask
 * about control: any direct household member controls every one (ADR 0044),
 * while a delegated Run, a Cubby agent or the system reaches only a Run of its
 * own user or a system Run.
 *
 * Pass only a user id to ask whose Run it is. A link that authorizes whoever
 * presses it (`RunAuthorizeAgentLink`) needs that narrower answer.
 */
export function workflowRunControlledBy(
  actorUserId: SQLWrapper,
  memberUserId: SQLWrapper,
  viewer: ActorContext | string,
) {
  const viewerId = typeof viewer === "string" ? viewer : viewer.userId;
  const own = sql`${actorUserId} IN (${systemActor().userId}, ${viewerId}) OR ${memberUserId} = ${viewerId}`;
  return typeof viewer !== "string" && isDirectMember(viewer)
    ? sql<boolean>`(${own} OR EXISTS (
        SELECT 1 FROM "LedgerParty" controller
        WHERE controller."userId" = ${viewerId}
          AND controller.kind = ${ledgerPartyKind.enum.member}
          AND ${notDeleted("controller")}))`
    : sql<boolean>`(${own})`;
}

type ControlledRun = {
  purpose: RunPurpose;
  actorUserId: string | null;
  ledgerPartyId: string | null;
};

/** Who asks: the actor, and the live member party of its login. */
type RunViewer = { actor: ActorContext; partyId: LedgerPartyId };

const sharedWith = (purpose: RunPurpose, { actor }: RunViewer) =>
  runPurposePolicy(purpose).control === "household" && isDirectMember(actor);

/** Whether this Run is a child `mail_import` Run managed by a parent receipt-repair Run. */
export const isReceiptRepairMailRun = (
  purpose: string,
  input: unknown,
): boolean =>
  purpose === runPurpose.enum.mail_import &&
  Boolean(mailResearchRunInput.safeParse(input).data?.receiptRepair);

/**
 * Whether the viewer may control a Run no Workflow executes. A photo Run may
 * work on the other member's party, so its own user's agent still controls it.
 */
export const agentRunControlledBy = (run: ControlledRun, viewer: RunViewer) =>
  sharedWith(run.purpose, viewer) ||
  run.ledgerPartyId === viewer.partyId ||
  (run.purpose === runPurpose.enum.photo_inventory &&
    run.actorUserId === viewer.actor.userId);

/**
 * Whether the viewer may stop the Run's live agent. This grants no reading:
 * its transcript stays with the member it acts for (`agent-proxy`).
 */
export const runAgentStoppableBy = (run: ControlledRun, viewer: RunViewer) =>
  sharedWith(run.purpose, viewer) ||
  (run.actorUserId === viewer.actor.userId &&
    agentRunControlledBy(run, viewer));

export async function loadRunController(db: Database, actor: ActorContext) {
  const [controller] = await getDb(db)
    .select({
      userId: user.id,
      name: user.name,
      email: user.email,
      ledgerPartyId: ledgerParty.id,
      ledgerPartyShortcode: ledgerParty.shortcode,
      ledgerPartyName: ledgerParty.name,
      ledgerPartyKind: ledgerParty.kind,
    })
    .from(ledgerParty)
    .innerJoin(user, eq(user.id, ledgerParty.userId))
    .where(
      and(
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  return controller;
}

export async function loadRunControlScopeByShortcode(
  db: Database,
  publicId: string,
  viewer: RunViewer,
) {
  const [scope] = await getDb(db)
    .select({
      runId: run.id,
      ledgerPartyId: run.ledgerPartyId,
      vendorAccountId: run.vendorAccountId,
      purpose: run.purpose,
      actorUserId: run.actorUserId,
      workflowControlled: workflowRunControlledBy(
        run.actorUserId,
        ledgerParty.userId,
        viewer.actor,
      ),
    })
    .from(run)
    .leftJoin(ledgerParty, eq(ledgerParty.id, run.ledgerPartyId))
    .where(
      and(eq(run.shortcode, runShortcode.parse(publicId)), notDeleted(run)),
    )
    .limit(1);
  if (!scope) throw new Error("Run was not found");
  const { workflowControlled, ...found } = scope;
  const purpose = runPurpose.parse(found.purpose);
  return {
    ...found,
    purpose,
    controlled: isExecutedRunPurpose(purpose)
      ? workflowControlled
      : agentRunControlledBy({ ...found, purpose }, viewer),
  };
}
