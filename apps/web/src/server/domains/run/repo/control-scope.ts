/** Run lifecycle authority does not require a purchase-agent execution session. */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { runShortcode } from "@cubby/schemas/purchase-import";
import { and, eq, sql, type SQLWrapper } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, run, user } from "~/server/db/schema";

/** System workflows belong to the household. Member workflows follow their actor or linked member. */
export function workflowRunControlledBy(
  actorUserId: SQLWrapper,
  memberUserId: SQLWrapper,
  viewerId: string,
) {
  return sql<boolean>`(${actorUserId} IN (${systemActor().userId}, ${viewerId}) OR ${memberUserId} = ${viewerId})`;
}

const runControllerPredicate = (userId: ActorContext["userId"]) =>
  and(
    eq(ledgerParty.userId, userId),
    eq(ledgerParty.kind, "member"),
    notDeleted(ledgerParty),
  );

export const runControllerExists = (db: Database, actor: ActorContext) =>
  sql`EXISTS (${getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .innerJoin(user, eq(user.id, ledgerParty.userId))
    .where(runControllerPredicate(actor.userId))})`;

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
    .where(runControllerPredicate(actor.userId))
    .limit(1);
  return controller;
}

export async function loadRunControlScopeByShortcode(
  db: Database,
  publicId: string,
) {
  const [scope] = await getDb(db)
    .select({
      runId: run.id,
      actorUserId: run.actorUserId,
      clientKey: run.clientKey,
      ledgerPartyId: run.ledgerPartyId,
      vendorAccountId: run.vendorAccountId,
      purpose: run.purpose,
    })
    .from(run)
    .where(
      and(eq(run.shortcode, runShortcode.parse(publicId)), notDeleted(run)),
    )
    .limit(1);
  if (!scope) throw new Error("Run was not found");
  return scope;
}
