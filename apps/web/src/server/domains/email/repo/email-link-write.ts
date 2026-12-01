import { buildActorContext } from "@cubby/schemas/context";
import type { EmailLinkProposer } from "@cubby/schemas/email-fields";
import {
  userId,
  type EmailId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull, like, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { decision as storedDecision } from "~/server/db/kernel-schema";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  email,
  emailPurchaseDecision,
  orderMailEvent,
} from "~/server/db/retained-tables";
import {
  emailLinkDecisionsReadForDecision,
  emailLinkDecisionsReadForEmail,
} from "~/server/domains/email/repo/email-decision-sql";
import { decide, householdWrite, recordSubject } from "~/server/kernel/api";

type Decision = typeof emailPurchaseDecision.$inferSelect;

/** A reviewed Email link is a root decision so later extraction events cannot replace it. */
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
      })
      .from(orderMailEvent)
      .innerJoin(email, eq(email.orderMailId, orderMailEvent.orderMailId))
      .where(
        and(
          eq(orderMailEvent.id, input.eventId),
          input.emailId ? eq(email.id, input.emailId) : undefined,
          isNull(email.deletedAt),
        ),
      )
      .orderBy(email.id)
      .limit(2);
    if (
      subjects.length !== 1 ||
      subjects[0]!.checksum !== input.evidenceChecksum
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
    const previous = current.find((row) => row.purchaseId === input.purchaseId);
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
    if (authority === "automatic" && memberChoice) return memberChoice;
    const root = recordSubject("email", subject.emailId);
    const value = { ...input, eventId, originalId: subject.originalId };
    // A member changes the canonical target's choice, including choices made
    // before a merge. Automatic publishers must preserve those older choices.
    const aliases =
      authority === "member"
        ? await q
            .select({ field: storedDecision.field })
            .from(storedDecision)
            .innerJoin(
              entityIdentity,
              sql`${storedDecision.field} = 'link:' || ${entityIdentity.id}::text`,
            )
            .where(
              and(
                eq(storedDecision.subject, root),
                eq(storedDecision.channel, "assignment"),
                eq(entityIdentity.mergedIntoId, input.purchaseId),
              ),
            )
        : [];
    const actor = buildActorContext(
      userId.parse(input.decidedByUserId),
      authority === "member" ? "web" : "system",
    );
    if (aliases.length)
      await decide(
        database,
        actor,
        [...new Set(aliases.map((row) => row.field!))].map((field) => ({
          channel: "assignment",
          kind: "none",
          subject: root,
          field,
          scopes: [{ kind: "emailState", key: subject.emailId }],
        })),
      );

    const [ref] = await decide(
      database,
      buildActorContext(
        userId.parse(input.decidedByUserId),
        authority === "member" ? "web" : "system",
      ),
      [
        {
          channel: "assignment",
          kind: "set",
          subject: root,
          field: `link:${input.purchaseId}`,
          value,
          scopes: [{ kind: "emailState", key: subject.emailId }],
        },
        ...(input.decision === "linked"
          ? [
              {
                channel: "assignment" as const,
                kind: "set" as const,
                subject: root,
                field: "purchaseId",
                value: input.purchaseId,
              },
              {
                channel: "assignment" as const,
                kind: "set" as const,
                subject: `emailEvent:${eventId}`,
                field: "purchaseId",
                value: input.purchaseId,
              },
            ]
          : []),
      ],
    );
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
        originalId: email.orderMailId,
        checksum: email.checksum,
      })
      .from(email)
      .where(and(eq(email.id, input.emailId), isNull(email.deletedAt)))
      .limit(1);
    if (!owner || owner.checksum !== input.evidenceChecksum)
      throw new Error(
        "Email evidence changed; refresh before correcting links",
      );
    const siblings = owner.originalId
      ? await q
          .select({ id: email.id })
          .from(email)
          .where(
            and(
              eq(email.orderMailId, owner.originalId),
              isNull(email.deletedAt),
            ),
          )
      : [{ id: owner.id }];
    const siblingIds = siblings.map((row) => row.id);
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
    const [rawLinks, siblingRawLinks] = await Promise.all([
      q
        .select({ id: storedDecision.id, field: storedDecision.field })
        .from(storedDecision)
        .where(
          inArray(
            storedDecision.id,
            current.map((row) => row.id),
          ),
        ),
      q
        .selectDistinctOn([storedDecision.subject, storedDecision.slot], {
          subject: storedDecision.subject,
          field: storedDecision.field,
          value: storedDecision.value,
          kind: storedDecision.kind,
        })
        .from(storedDecision)
        .where(
          and(
            inArray(
              storedDecision.subject,
              siblingIds
                .filter((id) => id !== input.emailId)
                .map((id) => `email:${id}`),
            ),
            eq(storedDecision.channel, "assignment"),
            like(storedDecision.field, "link:%"),
          ),
        )
        .orderBy(
          storedDecision.subject,
          storedDecision.slot,
          desc(storedDecision.at),
          desc(storedDecision.id),
        ),
    ]);
    if (rawLinks.length !== current.length)
      throw new Error(
        "Email link decisions changed; refresh before correcting",
      );
    const root = recordSubject("email", input.emailId);
    const clears = rawLinks.map((row) => ({
      channel: "assignment" as const,
      kind: "none" as const,
      subject: root,
      field: row.field!,
      scopes: [{ kind: "emailState" as const, key: input.emailId }],
    }));
    clears.push({
      channel: "assignment",
      kind: "none",
      subject: root,
      field: "purchaseId",
      scopes: [{ kind: "emailState", key: input.emailId }],
    });
    const eventIds = [
      ...new Set(current.flatMap((row) => (row.eventId ? [row.eventId] : []))),
    ];
    for (const eventId of eventIds) {
      const siblingUsesEvent = siblingRawLinks.some(
        (row) =>
          row.value &&
          typeof row.value === "object" &&
          row.kind === "set" &&
          row.field?.startsWith("link:") &&
          "eventId" in row.value &&
          row.value.eventId === eventId &&
          "decision" in row.value &&
          row.value.decision === "linked",
      );
      if (siblingUsesEvent) continue;
      const [pointerRow] = await q
        .select({
          id: storedDecision.id,
          value: storedDecision.value,
          kind: storedDecision.kind,
        })
        .from(storedDecision)
        .where(
          and(
            eq(storedDecision.subject, `emailEvent:${eventId}`),
            eq(storedDecision.channel, "assignment"),
            eq(storedDecision.field, "purchaseId"),
          ),
        )
        .orderBy(desc(storedDecision.at), desc(storedDecision.id))
        .limit(1);
      const pointedId =
        typeof pointerRow?.value === "string"
          ? pointerRow.value
          : pointerRow?.value &&
              typeof pointerRow.value === "object" &&
              "id" in pointerRow.value
            ? pointerRow.value.id
            : null;
      const [pointerTarget] = pointedId
        ? await q
            .select({
              id: entityIdentity.id,
              mergedIntoId: entityIdentity.mergedIntoId,
            })
            .from(entityIdentity)
            .where(eq(entityIdentity.id, sql`${pointedId}::uuid`))
            .limit(1)
        : [];
      const canonicalPointer =
        pointerTarget?.mergedIntoId ?? pointerTarget?.id ?? pointedId;
      if (
        pointerRow?.kind === "set" &&
        current.some((row) => row.purchaseId === canonicalPointer)
      )
        clears.push({
          channel: "assignment",
          kind: "none",
          subject: `emailEvent:${eventId}`,
          field: "purchaseId",
          scopes: [{ kind: "emailState", key: input.emailId }],
        });
    }
    await decide(
      database,
      buildActorContext(userId.parse(input.decidedByUserId), "system"),
      clears,
    );
    const { reconcileNow } = await import("~/server/kernel/api");
    await reconcileNow(
      database,
      siblingIds.map((key) => ({ kind: "emailState" as const, key })),
    );
    const { reconcileEmailAcceptedAssociationFindings } =
      await import("~/server/domains/purchase-import/repo/gmail/observations");
    for (const id of siblingIds)
      await reconcileEmailAcceptedAssociationFindings(database, id);
    return siblingIds;
  });
}
