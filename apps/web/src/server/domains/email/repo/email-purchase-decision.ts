import type { ActorContext } from "@cubby/schemas/context";
import {
  emailPurchaseDecisionInput,
  emailPurchaseDecisionOut,
  type EmailPurchaseDecisionInput,
} from "@cubby/schemas/email-actions";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { decisionChannel, decisionKind } from "@cubby/schemas/kernel/stage";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  ledgerParty,
  orderMailEvent,
  purchase,
  vendorAccount,
} from "~/server/db/schema";
import {
  emailLinkDecisionsReadForEmails,
  emailLinkDecisionHistoryReadForEmail,
  emailLinkDecisionHistoryReadForEmails,
} from "~/server/domains/email/repo/email-decision-sql";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import {
  emailPurchaseChoiceBasis,
  readEmailPurchaseEvidence,
  readExactOrderLinkCandidates,
} from "~/server/domains/email/repo/email-purchase-links";
import { writeEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { reopenMissingOriginalResearchForOrders } from "~/server/domains/email/repo/missing-original-disposition";
import { currentPurchaseLinkWait } from "~/server/domains/email/repo/purchase-link-choice";
import { reconcileEmailAcceptedAssociationFindings } from "~/server/domains/purchase-import/repo/gmail/observations";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  householdWrite,
  decide,
  reconcileNow,
  recordSubject,
} from "~/server/kernel/api";

/** The reviewed checksum guards the member's root decision against stale source evidence. */
export async function decideEmailPurchase(
  db: Database,
  raw: EmailPurchaseDecisionInput,
  actor: ActorContext,
  options: {
    eventId?: string;
    originalId?: string;
  } = {},
) {
  const input = emailPurchaseDecisionInput.parse(raw);
  requireMemberControl(actor);
  return householdWrite(db, async (database) => {
    const q = repositoryQueries(database);
    const purchaseId = await resolveOrThrow(
      database,
      "purchase",
      input.purchaseId,
    );
    const [mail] = await q
      .select({ row: email, owner: ledgerParty.userId })
      .from(email)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, email.ledgerPartyId),
          isNull(ledgerParty.deletedAt),
        ),
      )
      .where(
        and(
          eq(email.shortcode, parseShortcodeFor("email", input.id)),
          isNull(email.deletedAt),
        ),
      )
      .limit(1);
    if (!mail || mail.owner !== actor.userId)
      throw createAppError(
        "EMAIL_NOT_FOUND",
        "Only the Email's owner can review its Purchase link.",
      );
    if (
      mail.row.checksum !== input.expectedChecksum ||
      (options.originalId && mail.row.orderMailId !== options.originalId)
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "Email evidence changed; refresh before deciding.",
      );
    const historyView = emailLinkDecisionHistoryReadForEmail(
      sql`${mail.row.id}::uuid`,
    );
    const historyLinks = await q
      .select()
      .from(historyView)
      .where(eq(historyView.emailId, mail.row.id));
    const basisMatches = historyLinks.filter(
      (link) =>
        link.emailId === mail.row.id &&
        link.purchaseId === purchaseId &&
        link.evidenceChecksum === input.expectedChecksum &&
        link.eventId !== null &&
        emailPurchaseChoiceBasis({
          emailId: mail.row.id,
          purchaseId: link.purchaseId,
          eventId: link.eventId,
          decisionId: link.id,
        }) === input.choiceBasis,
    );
    const currentEvidence = await readEmailPurchaseEvidence(
      database,
      [parseEntityId("email", mail.row.id)],
      null,
      "respect",
      "live",
    );
    const currentBasisMatch = currentEvidence.find(
      (link) =>
        link.emailId === mail.row.id &&
        link.purchaseId === purchaseId &&
        link.eventId !== null &&
        emailPurchaseChoiceBasis({
          emailId: mail.row.id,
          purchaseId: link.purchaseId,
          eventId: link.eventId,
          decisionId: link.decisionId,
          frontier: link.kind === "suggested" ? currentEvidence : undefined,
        }) === input.choiceBasis,
    );
    const selectedHistoryLink = basisMatches[0] ?? null;
    const latestTargetChoice = selectedHistoryLink
      ? historyLinks
          .filter(
            (link) =>
              link.emailId === mail.row.id &&
              link.purchaseId === purchaseId &&
              link.eventId === selectedHistoryLink.eventId &&
              link.evidenceChecksum === input.expectedChecksum,
          )
          .sort(
            (left, right) =>
              (right.createdAt?.getTime() ?? 0) -
                (left.createdAt?.getTime() ?? 0) ||
              right.id.localeCompare(left.id),
          )[0]
      : null;
    if (
      selectedHistoryLink &&
      latestTargetChoice?.id !== selectedHistoryLink.id
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "A newer Purchase-link choice exists; refresh before deciding.",
      );
    const currentEventMatch =
      !selectedHistoryLink && !currentBasisMatch && mail.row.orderMailId
        ? (
            await q
              .select({ id: orderMailEvent.id })
              .from(orderMailEvent)
              .where(
                and(
                  eq(orderMailEvent.orderMailId, mail.row.orderMailId),
                  isNull(orderMailEvent.supersededAt),
                ),
              )
          ).find(
            (event) =>
              !currentEvidence.some(
                (link) =>
                  link.eventId === event.id &&
                  link.purchaseId === purchaseId &&
                  link.kind !== "suggested",
              ) &&
              emailPurchaseChoiceBasis({
                emailId: mail.row.id,
                purchaseId,
                eventId: event.id,
                frontier: currentEvidence,
              }) === input.choiceBasis,
          )
        : undefined;
    const selectedEventId =
      selectedHistoryLink?.eventId ??
      currentBasisMatch?.eventId ??
      currentEventMatch?.id ??
      null;
    if (
      !selectedEventId ||
      (options.eventId && options.eventId !== selectedEventId)
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "The Email's Purchase-link choice changed; read it again before deciding.",
      );
    if (
      currentEvidence.some(
        (link) => link.kind === "accepted" && link.purchaseId === purchaseId,
      )
    ) {
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "An accepted import source must be corrected through its Purchase evidence.",
      );
    }
    if (input.decision === "distinct") {
      const currentChoice =
        Boolean(currentBasisMatch) || selectedHistoryLink?.active === true;
      if (!currentChoice) {
        const wait = await currentPurchaseLinkWait(
          database,
          parseEntityId("email", mail.row.id),
          input.expectedChecksum,
        );
        if (
          !wait?.validPrevious ||
          !selectedHistoryLink ||
          selectedHistoryLink.decision !== "linked" ||
          selectedHistoryLink.authority !== "automatic" ||
          selectedHistoryLink.proposedBy !== "agent"
        )
          throw createAppError(
            "MAIL_EVIDENCE_STALE",
            "The member Purchase-link choice is no longer current; read the Email again.",
          );
      }
    }
    const [target] = await q
      .select({
        row: purchase,
        owner: vendorAccount.ledgerPartyId,
        vendorId: vendorAccount.vendorId,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          isNull(vendorAccount.deletedAt),
        ),
      )
      .where(and(eq(purchase.id, purchaseId), isNull(purchase.deletedAt)))
      .limit(1);
    if (!target || (target.owner && target.owner !== mail.row.ledgerPartyId))
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "The Purchase must be live and available to the Email's owner.",
      );
    const events = mail.row.orderMailId
      ? await q
          .select({ id: orderMailEvent.id })
          .from(orderMailEvent)
          .where(
            and(
              eq(orderMailEvent.orderMailId, mail.row.orderMailId),
              isNull(orderMailEvent.supersededAt),
              selectedEventId
                ? eq(orderMailEvent.id, selectedEventId)
                : undefined,
            ),
          )
          .limit(2)
      : [];
    const event = events[0];
    if (!event || events.length !== 1)
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "Name the order event when an Email describes several orders.",
      );
    await publishEmailLinkDecision(
      database,
      {
        eventId: event.id,
        purchaseId: parseEntityId("purchase", purchaseId),
        decision: input.decision,
        evidenceChecksum: input.expectedChecksum,
        decidedByUserId: actor.userId,
        proposedBy: "member",
        emailId: mail.row.id,
      },
      "member",
      selectedHistoryLink?.id && selectedHistoryLink.active
        ? {
            decisionId: selectedHistoryLink.id,
            emailId: mail.row.id,
          }
        : undefined,
    );
    if (input.decision === "linked" && target.row.orderId && target.vendorId)
      await reopenMissingOriginalResearchForOrders(database, {
        ledgerPartyId: mail.row.ledgerPartyId,
        orders: [{ orderId: target.row.orderId, vendorId: target.vendorId }],
      });
    if (input.decision === "linked")
      await decide(database, actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: recordSubject("email", mail.row.id),
          field: "classification",
          value: "related",
          scopes: [{ kind: "emailState", key: mail.row.id }],
        },
      ]);
    if (input.decision === "distinct") {
      const judgment = {
        kind: "unresolved" as const,
        category: "identity_ambiguity" as const,
        waitingOn: null,
        reason:
          "A member marked this order distinct from the selected Purchase; resume research from the retained Email.",
      };
      await decide(database, actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: recordSubject("email", mail.row.id),
          field: `outcome:${input.expectedChecksum}`,
          value: judgment,
          scopes: [{ kind: "emailState", key: mail.row.id }],
        },
        {
          channel: "assignment",
          kind: "set",
          subject: recordSubject("email", mail.row.id),
          field: "classification",
          value: "related",
          scopes: [{ kind: "emailState", key: mail.row.id }],
        },
      ]);
      await writeEmailStateWhere(
        database,
        { status: "unsettled" },
        eq(email.id, mail.row.id),
      );
    }
    await republishEmailRelationship(database, mail.row.id);
    await reconcileEmailAcceptedAssociationFindings(
      database,
      parseEntityId("email", mail.row.id),
    );
    return emailPurchaseDecisionOut.parse({
      id: input.id,
      purchaseId: input.purchaseId,
      state: input.decision,
    });
  });
}

/** A current typed Purchase-link wait offers a member both supported answers. */
export async function purchaseLinkQuestionActions(
  db: Database,
  shortcodes: readonly string[],
  memberPartyId?: LedgerPartyId,
): Promise<Map<string, KernelGapAction[]>> {
  if (!shortcodes.length) return new Map();
  const q = repositoryQueries(db);
  const emails = await q
    .select({
      id: email.id,
      shortcode: email.shortcode,
      checksum: email.checksum,
      purchaserAtMicros: sql<string | null>`(
        SELECT floor(extract(epoch from max(purchaser.at)) * 1000000)::bigint::text
        FROM "Decision" purchaser
        WHERE purchaser.subject = 'email:' || "Email".id::text
          AND purchaser.channel = ${decisionChannel.enum.assignment}
          AND purchaser.slot = ${"purchaser"}
          AND purchaser.kind = ${decisionKind.enum.set}
          AND purchaser.value->>'checksum' = "Email".checksum
      )`,
    })
    .from(email)
    .where(
      and(
        inArray(email.shortcode, [...shortcodes]),
        isNull(email.deletedAt),
        memberPartyId ? eq(email.ledgerPartyId, memberPartyId) : undefined,
      ),
    );
  if (!emails.length) return new Map();
  const links = emailLinkDecisionsReadForEmails(
    uuidArrayParam(emails.map((row) => row.id)),
  );
  const historyView = emailLinkDecisionHistoryReadForEmails(
    uuidArrayParam(emails.map((row) => row.id)),
  );
  const [candidates, historyLinks] = await Promise.all([
    q
      .select()
      .from(links)
      .where(
        and(
          inArray(
            links.emailId,
            emails.map((row) => row.id),
          ),
          eq(links.active, true),
        ),
      ),
    q
      .select()
      .from(
        emails.length === 1
          ? emailLinkDecisionHistoryReadForEmail(sql`${emails[0]!.id}::uuid`)
          : historyView,
      )
      .where(
        inArray(
          historyView.emailId,
          emails.map((row) => row.id),
        ),
      ),
  ]);
  const waits = await Promise.all(
    emails.map(
      async (mail) =>
        [
          mail.id,
          mail.checksum
            ? await currentPurchaseLinkWait(
                db,
                parseEntityId("email", mail.id),
                mail.checksum,
              )
            : null,
        ] as const,
    ),
  );
  const waitByEmail = new Map(waits);
  const purchaserAnsweredAfterWait = (mail: (typeof emails)[number]) => {
    if (mail.purchaserAtMicros === null) return false;
    const wait = waitByEmail.get(mail.id);
    return (
      !wait ||
      BigInt(mail.purchaserAtMicros) >= BigInt(wait.latest.timestampMicros)
    );
  };
  const eligibleEmails = new Set(
    emails.flatMap((mail) => {
      if (purchaserAnsweredAfterWait(mail)) return [];
      const currentDistinctChoice = historyLinks.some(
        (link) =>
          link.emailId === mail.id &&
          link.evidenceChecksum === mail.checksum &&
          link.active &&
          link.authority === "member" &&
          link.decision === "distinct",
      );
      return waitByEmail.get(mail.id)?.validPrevious || currentDistinctChoice
        ? [mail.id]
        : [];
    }),
  );
  const historicalOptions = await Promise.all(
    emails.map(async (mail) => {
      if (!mail.checksum || purchaserAnsweredAfterWait(mail)) return [];
      const wait = waitByEmail.get(mail.id);
      const currentMemberChoices = historyLinks.filter(
        (link) =>
          link.emailId === mail.id &&
          link.active &&
          link.authority === "member" &&
          ["linked", "dismissed", "distinct"].includes(link.decision),
      );
      const hasCurrentDistinctChoice = currentMemberChoices.some(
        (link) =>
          link.evidenceChecksum === mail.checksum &&
          link.decision === "distinct",
      );
      if (!wait?.validPrevious && !hasCurrentDistinctChoice) return [];
      return historyLinks.flatMap((link) => {
        const memberChoice = currentMemberChoices.find(
          (choice) => choice.purchaseId === link.purchaseId,
        );
        const agentLink =
          link.decision === "linked" &&
          link.authority === "automatic" &&
          link.proposedBy === "agent";
        const memberDistinct =
          link.active &&
          link.decision === "distinct" &&
          link.authority === "member";
        const currentLink = candidates.some(
          (current) =>
            current.emailId === mail.id &&
            current.purchaseId === link.purchaseId,
        );
        return link.emailId === mail.id &&
          link.evidenceChecksum === mail.checksum &&
          Boolean(link.eventId) &&
          (agentLink || memberDistinct) &&
          (!memberChoice || memberChoice.id === link.id) &&
          (!currentLink || memberDistinct)
          ? [link]
          : [];
      });
    }),
  ).then((rows) => rows.flat());
  const targetIds = [
    ...new Set([
      ...candidates.map((row) => row.purchaseId),
      ...historicalOptions.map((row) => row.purchaseId),
    ]),
  ];
  const targets = targetIds.length
    ? await q
        .select({ id: purchase.id, shortcode: purchase.shortcode })
        .from(purchase)
        .where(inArray(purchase.id, targetIds))
    : [];
  return new Map(
    emails.flatMap((row) => {
      if (!row.checksum || !eligibleEmails.has(row.id)) return [];
      const actions = candidates
        .filter(
          (link) =>
            link.emailId === row.id &&
            link.evidenceChecksum === row.checksum &&
            link.decision === "linked" &&
            link.authority === "automatic" &&
            link.proposedBy === "agent" &&
            link.eventId !== null,
        )
        .flatMap((link) => {
          const target = targets.find(
            (candidate) => candidate.id === link.purchaseId,
          );
          if (!target) return [];
          const common = {
            channel: "assignment" as const,
            kind: "set" as const,
            subject: recordSubject("email", row.id),
            field: "emailPurchaseLink",
          };
          const valueFor = (decision: "linked" | "distinct") => ({
            purchaseId: parseShortcodeFor("purchase", target.shortcode),
            choiceBasis: emailPurchaseChoiceBasis({
              emailId: row.id,
              purchaseId: link.purchaseId,
              eventId: link.eventId,
              decisionId: link.id,
            }),
            expectedChecksum: row.checksum,
            decision,
          });
          return [
            {
              ...common,
              value: valueFor("linked"),
              label: `Link to ${target.shortcode}`,
            },
            {
              ...common,
              value: valueFor("distinct"),
              label: `Mark distinct from ${target.shortcode}`,
            },
          ];
        })
        .concat(
          historicalOptions
            .filter((link) => link.emailId === row.id)
            .flatMap((link) => {
              const target = targets.find(
                (candidate) => candidate.id === link.purchaseId,
              );
              if (!target || !link.eventId) return [];
              const common = {
                channel: "assignment" as const,
                kind: "set" as const,
                subject: recordSubject("email", row.id),
                field: "emailPurchaseLink",
              };
              const valueFor = (decision: "linked" | "distinct") => ({
                purchaseId: parseShortcodeFor("purchase", target.shortcode),
                choiceBasis: emailPurchaseChoiceBasis({
                  emailId: row.id,
                  purchaseId: link.purchaseId,
                  eventId: link.eventId,
                  decisionId: link.id,
                }),
                expectedChecksum: row.checksum,
                decision,
              });
              return [
                {
                  ...common,
                  value: valueFor("linked"),
                  label: `Link to ${target.shortcode}`,
                },
                {
                  ...common,
                  value: valueFor("distinct"),
                  label: `Mark distinct from ${target.shortcode}`,
                },
              ];
            }),
        );
      return actions.length ? [[row.shortcode, actions] as const] : [];
    }),
  );
}

async function republishEmailRelationship(db: Database, emailId: string) {
  await reconcileNow(db, [{ kind: "emailState", key: emailId }]);
}

/** Exact links are derived from evidence; this entry point only dirties and settles their scopes. */
export async function reconcileEmailOrderInputs(
  db: Database,
  scope: { emailIds: readonly string[] } | { purchaseIds: readonly string[] },
): Promise<number> {
  const candidates = await readExactOrderLinkCandidates(db, scope);
  const purchaseIds =
    "purchaseIds" in scope
      ? scope.purchaseIds
      : [...new Set(candidates.map((row) => row.purchaseId))];
  if (purchaseIds.length) {
    const orders = await repositoryQueries(db)
      .select({
        orderId: purchase.orderId,
        vendorId: vendorAccount.vendorId,
        ledgerPartyId: sql<
          string | null
        >`coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId})`,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          isNull(vendorAccount.deletedAt),
        ),
      )
      .where(
        inArray(
          purchase.id,
          purchaseIds.map((id) => parseEntityId("purchase", id)),
        ),
      );
    for (const order of orders)
      if (order.orderId && order.vendorId && order.ledgerPartyId)
        await reopenMissingOriginalResearchForOrders(db, {
          ledgerPartyId: order.ledgerPartyId,
          orders: [{ orderId: order.orderId, vendorId: order.vendorId }],
        });
  }
  const ids =
    "emailIds" in scope
      ? scope.emailIds
      : [...new Set(candidates.map((row) => row.emailId))];
  await reconcileNow(
    db,
    ids.map((key) => ({ kind: "emailState", key })),
  );
  return candidates.length;
}
