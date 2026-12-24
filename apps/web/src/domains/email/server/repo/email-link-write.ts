import { buildActorContext } from "@cubby/schemas/context";
import type { EmailLinkProposer } from "@cubby/schemas/email-fields";
import {
  userId,
  type EmailId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  emailLinkDecisionsReadForDecision,
  emailLinkDecisionsReadForEmail,
} from "~/domains/email/server/repo/email-decision-sql";
import type { emailLinkProjection } from "~/domains/email/server/repo/email-link-decision";
import { emailLinkGroup } from "~/domains/email/server/repo/email-purchase-links";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import type { Database } from "~/server/db/database";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  email,
  orderMail,
  orderMailEvent,
  purchase,
} from "~/server/db/retained-tables";
import { decision as storedDecision } from "~/server/db/tables/field-provenance";

type Decision = typeof emailLinkProjection.$inferSelect;

/** Store the choice against the retained event and exact Purchase. */
export async function publishEmailLinkDecision(
  db: Database,
  input: {
    eventId: string;
    purchaseId: PurchaseId;
    decision: "linked" | "dismissed" | "distinct";
    evidenceChecksum: string;
    decidedByUserId: string;
    proposedBy: EmailLinkProposer | null;
    emailId?: EmailId;
  },
  authority: "member" | "automatic" = "member",
  expected?: { decisionId: string; emailId: string },
): Promise<Decision> {
  return withMoneyLock(db, async (database) => {
    const q = getDb(database);
    const subjects = await q
      .select({
        eventId: orderMailEvent.id,
        emailId: email.id,
        originalId: orderMailEvent.orderMailId,
        checksum: email.checksum,
        originalChecksum: orderMail.rawChecksum,
        partyId: email.ledgerPartyId,
        vendorId: orderMail.vendorId,
        orderId: orderMailEvent.orderId,
      })
      .from(orderMailEvent)
      .innerJoin(email, eq(email.orderMailId, orderMailEvent.orderMailId))
      .innerJoin(orderMail, eq(orderMail.id, orderMailEvent.orderMailId))
      .where(
        and(
          eq(orderMailEvent.id, input.eventId),
          isNull(orderMailEvent.supersededAt),
          eq(orderMail.ledgerPartyId, email.ledgerPartyId),
          input.emailId ? eq(email.id, input.emailId) : undefined,
          isNull(email.deletedAt),
        ),
      )
      .orderBy(email.id)
      .limit(2);
    if (
      subjects.length !== 1 ||
      subjects[0]!.checksum !== input.evidenceChecksum ||
      subjects[0]!.originalChecksum !== input.evidenceChecksum
    )
      throw new Error("Email evidence changed; refresh before deciding");
    const subject = subjects[0]!;
    if (expected) {
      const heldLinks = emailLinkDecisionsReadForDecision(
        sql`${expected.decisionId}`,
      );
      const [held] = await q
        .select()
        .from(heldLinks)
        .where(eq(heldLinks.id, expected.decisionId));
      if (
        !held?.active ||
        held.emailId !== expected.emailId ||
        held.purchaseId !== input.purchaseId ||
        held.evidenceChecksum !== input.evidenceChecksum
      )
        throw new Error(
          "Email decision evidence is stale; refresh before deciding",
        );
    }
    const links = emailLinkDecisionsReadForEmail(sql`${subject.emailId}::uuid`);
    const current = await q
      .select()
      .from(links)
      .where(and(eq(links.emailId, subject.emailId), eq(links.active, true)));
    // The resolved uuid, not the caller's spelling: scoped reads compare the
    // stored `eventId` to OrderMailEvent ids as exact text.
    const eventId = subject.eventId;
    const previous = current.find(
      (row) => row.purchaseId === input.purchaseId && row.eventId === eventId,
    );
    if (
      previous &&
      previous.eventId === eventId &&
      previous.decision === input.decision &&
      previous.evidenceChecksum === input.evidenceChecksum &&
      previous.authority === authority &&
      previous.decidedByUserId === input.decidedByUserId &&
      previous.proposedBy === input.proposedBy
    ) {
      return previous;
    }
    const memberChoice = current.find(
      (row) =>
        row.authority === "member" &&
        row.purchaseId === input.purchaseId &&
        (["dismissed", "distinct"].includes(row.decision) ||
          row.eventId === eventId),
    );
    if (authority === "automatic") {
      if (memberChoice) return memberChoice;
      if (
        current.some(
          (link) =>
            link.eventId === eventId &&
            link.decision === "linked" &&
            link.authority === "member",
        )
      )
        throw new Error("A member decision protects this Email link");
    }
    const root = `email:${subject.emailId}`;
    const value = {
      ...input,
      emailId: subject.emailId,
      eventId,
      originalId: subject.originalId,
    };
    const fieldsToClear = await readLinkFields(
      database,
      current
        .filter(
          (link) =>
            link.eventId === eventId &&
            (link.purchaseId === input.purchaseId ||
              (input.decision === "linked" && link.decision === "linked")),
        )
        .map((link) => link.id),
    );
    const field = `link:${input.purchaseId}:${eventId}`;
    const actor = buildActorContext(
      userId.parse(input.decidedByUserId),
      authority === "member" ? "web" : "system",
    );
    const [target] =
      authority === "member"
        ? await q
            .select({ vendorId: purchase.vendorId, orderId: purchase.orderId })
            .from(purchase)
            .where(eq(purchase.id, input.purchaseId))
        : [];
    const eventGroup = emailLinkGroup(
      subject.partyId,
      subject.vendorId,
      subject.orderId,
    );
    const group =
      input.decision !== "dismissed" &&
      target &&
      eventGroup &&
      emailLinkGroup(subject.partyId, target.vendorId, target.orderId) ===
        eventGroup
        ? eventGroup
        : null;
    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    const actorId = actor.agentId ?? actor.userId;
    const rowsToInsert = [
      {
        channel: "assignment" as const,
        kind: "set" as const,
        subject: root,
        slot: field,
        field,
        value,
        other: null,
        actorKind,
        actorId,
      },
      ...(group
        ? [
            {
              channel: "assignment" as const,
              kind: "set" as const,
              subject: group,
              slot:
                input.decision === "linked"
                  ? "purchaseId"
                  : `distinct:${input.purchaseId}`,
              field:
                input.decision === "linked"
                  ? "purchaseId"
                  : `distinct:${input.purchaseId}`,
              value,
              other: null,
              actorKind,
              actorId,
            },
          ]
        : []),
      ...fieldsToClear
        .filter(
          (previous) => previous.field !== field || previous.subject !== root,
        )
        .map((previous) => ({
          channel: "assignment" as const,
          kind: "none" as const,
          subject: previous.subject,
          slot: previous.field,
          field: previous.field,
          value: { ...value, purchaseId: previous.field.split(":")[1]! },
          other: null,
          actorKind,
          actorId,
        })),
    ];
    const [ref] = await q
      .insert(storedDecision)
      .values(rowsToInsert)
      .returning({ id: storedDecision.id });
    await reconcileEmail(database, subject.emailId);
    const [row] = await q.select().from(links).where(eq(links.id, ref!.id));
    if (!row) throw new Error("Email link decision returned no row");
    return row;
  });
}

/** The Decisions that withdraw an Email's automatic links: the order number
 * their events copied from the Purchase then proves nothing. */
export const emailLinkWithdrawals = (
  links: readonly { subject: string; field: string }[],
  owner: { id: string; originalId: string | null },
  actorId: string,
) =>
  links.map(({ subject, field }) => ({
    channel: "assignment" as const,
    kind: "none" as const,
    subject,
    slot: field,
    field,
    value: {
      emailId: owner.id,
      originalId: owner.originalId,
      withdrawn: true,
      purchaseId: field.split(":")[1]!,
      eventId: field.split(":")[2]!,
    },
    other: null,
    actorKind: "system" as const,
    actorId,
  }));

/** Retract only one Email's unsupported automatic links; receipts and siblings remain intact. */
export async function retractAutomaticEmailLinks(
  db: Database,
  input: {
    emailId: EmailId;
    evidenceChecksum: string;
    decidedByUserId: string;
  },
): Promise<EmailId[]> {
  return withMoneyLock(db, async (database) => {
    const q = getDb(database);
    const [owner] = await q
      .select({
        id: email.id,
        checksum: email.checksum,
        originalId: email.orderMailId,
      })
      .from(email)
      .where(and(eq(email.id, input.emailId), isNull(email.deletedAt)))
      .limit(1);
    if (!owner || owner.checksum !== input.evidenceChecksum)
      throw new Error(
        "Email evidence changed; refresh before correcting links",
      );
    const emailLinks = emailLinkDecisionsReadForEmail(
      sql`${input.emailId}::uuid`,
    );
    const current = await q
      .select()
      .from(emailLinks)
      .where(
        and(eq(emailLinks.emailId, input.emailId), eq(emailLinks.active, true)),
      );
    if (
      !current.length ||
      current.some(
        (row) =>
          row.decision !== "linked" ||
          row.evidenceChecksum !== input.evidenceChecksum ||
          row.authority !== "automatic" ||
          row.proposedBy !== "agent",
      )
    )
      throw new Error(
        "A member or non-Agent decision protects this Email link",
      );
    const fields = await readLinkFields(
      database,
      current.map((row) => row.id),
    );
    if (fields.length !== current.length)
      throw new Error(
        "Email link decisions changed; refresh before correcting",
      );
    await q
      .insert(storedDecision)
      .values(emailLinkWithdrawals(fields, owner, input.decidedByUserId));
    await reconcileEmail(database, input.emailId);
    return [input.emailId];
  });
}

async function readLinkFields(db: Database, ids: readonly string[]) {
  if (!ids.length) return [];
  const rows = await getDb(db)
    .select({ field: storedDecision.field, subject: storedDecision.subject })
    .from(storedDecision)
    .where(inArray(storedDecision.id, [...ids]));
  return rows.flatMap(({ field, subject }) =>
    field ? [{ field, subject }] : [],
  );
}
