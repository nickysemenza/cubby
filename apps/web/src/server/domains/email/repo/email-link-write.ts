import { buildActorContext } from "@cubby/schemas/context";
import type { EmailLinkProposer } from "@cubby/schemas/email-fields";
import {
  userId,
  type EmailId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { decision as storedDecision } from "~/server/db/kernel-schema";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  email,
  orderMail,
  orderMailEvent,
  purchase,
} from "~/server/db/retained-tables";
import {
  emailLinkDecisionsReadForDecision,
  emailLinkDecisionsReadForEmail,
} from "~/server/domains/email/repo/email-decision-sql";
import type { emailLinkProjection } from "~/server/domains/email/repo/email-link-decision";
import { emailLinkGroup } from "~/server/domains/email/repo/email-purchase-links";
import { decide, householdWrite, recordSubject } from "~/server/kernel/api";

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
  return householdWrite(db, async (database) => {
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
      const { reconcileEmailAcceptedAssociationFindings } =
        await import("~/server/domains/purchase-import/repo/gmail/observations");
      await reconcileEmailAcceptedAssociationFindings(
        database,
        subject.emailId,
      );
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
    const root = recordSubject("email", subject.emailId);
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
    const scopes = [{ kind: "emailState", key: subject.emailId }];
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
    const [ref] = await decide(database, actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: root,
        field,
        value,
        scopes,
      },
      ...(group
        ? [
            {
              channel: "assignment" as const,
              kind: "set" as const,
              subject: group,
              field:
                input.decision === "linked"
                  ? "purchaseId"
                  : `distinct:${input.purchaseId}`,
              value,
              scopes,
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
          field: previous.field,
          value: { ...value, purchaseId: previous.field.split(":")[1]! },
          scopes,
        })),
    ]);
    const [row] = await q.select().from(links).where(eq(links.id, ref!.id));
    if (!row) throw new Error("Email link decision returned no row");
    const { reconcileEmailAcceptedAssociationFindings } =
      await import("~/server/domains/purchase-import/repo/gmail/observations");
    await reconcileEmailAcceptedAssociationFindings(database, subject.emailId);
    return row;
  });
}

/** Retract only one Email's unsupported automatic links; receipts and siblings remain intact. */
export async function retractAutomaticEmailLinks(
  db: Database,
  input: {
    emailId: EmailId;
    evidenceChecksum: string;
    decidedByUserId: string;
  },
): Promise<EmailId[]> {
  return householdWrite(db, async (database) => {
    const q = getDb(database);
    const [owner] = await q
      .select({
        id: email.id,
        checksum: email.checksum,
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
    const scopes = [{ kind: "emailState", key: input.emailId }];
    const clears = fields.map(({ subject, field }) => ({
      channel: "assignment" as const,
      kind: "none" as const,
      subject,
      field,
      value: {
        emailId: input.emailId,
        purchaseId: field.split(":")[1]!,
        eventId: field.split(":")[2]!,
      },
      scopes,
    }));
    await decide(
      database,
      buildActorContext(userId.parse(input.decidedByUserId), "system"),
      clears,
    );
    const { reconcileNow } = await import("~/server/kernel/api");
    await reconcileNow(database, scopes);
    const { reconcileEmailAcceptedAssociationFindings } =
      await import("~/server/domains/purchase-import/repo/gmail/observations");
    await reconcileEmailAcceptedAssociationFindings(database, input.emailId);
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
