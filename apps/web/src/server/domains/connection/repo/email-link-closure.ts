import { entitySchema } from "@cubby/schemas/entity";
import type { EntityRef } from "@cubby/schemas/entity";
import { connectionCandidate } from "@cubby/schemas/entity-connections";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { decision, scopeState } from "~/server/db/kernel-schema";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import { connectionCandidateEvidence } from "~/server/db/retained-tables";
import {
  connectionEvidence,
  connectionSubject,
} from "~/server/domains/connection/repo/connection-kernel";
import { emailLinkDecisionsReadForEmails } from "~/server/domains/email/repo/email-decision-sql";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { append, evidenceRow, reconcileNow } from "~/server/kernel/api";
import { householdWrite } from "~/server/kernel/gate";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

const pendingRow = z.object({
  id: z.uuid(),
  scopeKey: z.string(),
  sourceId: z.uuid(),
  targetId: z.uuid(),
  fingerprint: z.string(),
  candidate: connectionCandidate,
  basis: z.json(),
});
const linkDependencies = z.object({
  originalId: z.uuid(),
  eventId: z.uuid(),
  expectedChecksum: z.string(),
});
const closurePlan = z.object({
  evidenceId: z.uuid(),
  scopeKey: z.string(),
  sourceId: z.uuid(),
  targetId: z.uuid(),
  candidateFingerprint: z.string(),
  candidate: connectionCandidate,
  linkDecisionId: z.uuid(),
  eventId: z.uuid(),
  checksum: z.string(),
});
export type EmailLinkClosurePlan = z.infer<typeof closurePlan>;

/** Pending scopes are revisited even when a current link suppresses retrieval. */
export async function prepareCurrentEmailPurchaseLinkClosures(
  db: Database,
  source: EntityRef,
): Promise<EmailLinkClosurePlan[]> {
  if (source.entityKind !== "email" && source.entityKind !== "purchase")
    return [];
  const sourceId = await resolveOrThrow(db, source.entityKind, source.entityId);
  const rows = await getDb(db).execute(
    sql`SELECT latest.id, latest."scopeKey", latest."sourceId", latest."targetId",
        latest.fingerprint, latest.candidate, latest.basis
      FROM "ScopeState" state
      JOIN LATERAL (
        SELECT evidence.* FROM "ConnectionCandidateEvidence" evidence
        WHERE evidence."scopeKey"=state."scopeKey"
        ORDER BY evidence."createdAt" DESC,evidence.id DESC LIMIT 1
      ) latest ON true
      WHERE state."scopeKind"=${"connections"} AND jsonb_array_length(state.gaps)>0
        AND latest."sourceEntity"=${entitySchema.enum.email}
        AND latest."targetEntity"=${entitySchema.enum.purchase}
        AND ${source.entityKind === "email" ? sql`latest."sourceId"=${sourceId}::uuid` : sql`latest."targetId"=${sourceId}::uuid`}
      ORDER BY latest."scopeKey"`,
    "objects",
  );
  const pending = z.array(pendingRow).parse(rows);
  if (!pending.length) return [];
  const emailIds = [...new Set(pending.map((row) => row.sourceId))];
  const projection = emailLinkDecisionsReadForEmails(uuidArrayParam(emailIds));
  const links = await getDb(db).select().from(projection);
  const plans: EmailLinkClosurePlan[] = [];
  for (const row of pending) {
    if (row.candidate.relation !== "email-purchase") continue;
    const dependencies = z
      .object({ dependencies: linkDependencies })
      .safeParse(row.basis);
    if (!dependencies.success) continue;
    const proof = dependencies.data.dependencies;
    const link = links.find(
      (item) =>
        item.id &&
        item.active &&
        item.authority === "automatic" &&
        item.decision === "linked" &&
        item.emailId === row.sourceId &&
        item.purchaseId === row.targetId &&
        item.eventId === proof.eventId &&
        item.originalId === proof.originalId &&
        item.evidenceChecksum === proof.expectedChecksum,
    );
    if (!link) continue;
    plans.push(
      closurePlan.parse({
        evidenceId: row.id,
        scopeKey: row.scopeKey,
        sourceId: row.sourceId,
        targetId: row.targetId,
        candidateFingerprint: row.fingerprint,
        candidate: row.candidate,
        linkDecisionId: link.id,
        eventId: link.eventId,
        checksum: link.evidenceChecksum,
      }),
    );
  }
  return plans;
}

/** Retire duplicate asks only while their exact automatic Email link remains current. */
export async function publishCurrentEmailLinkClosures(
  db: Database,
  plans: readonly EmailLinkClosurePlan[],
) {
  if (!plans.length) return;
  await householdWrite(db, async (tx) => {
    await piPublicationCheck()?.([
      ...new Set(plans.flatMap((row) => [row.sourceId, row.targetId])),
    ]);
    const scopes = [];
    const appendRows = [];
    for (const plan of plans) {
      const [latest] = await getDb(tx)
        .select({ id: connectionCandidateEvidence.id })
        .from(connectionCandidateEvidence)
        .where(eq(connectionCandidateEvidence.scopeKey, plan.scopeKey))
        .orderBy(
          desc(connectionCandidateEvidence.createdAt),
          desc(connectionCandidateEvidence.id),
        )
        .limit(1);
      if (latest?.id !== plan.evidenceId) continue;
      const [state] = await getDb(tx)
        .select({ gaps: scopeState.gaps })
        .from(scopeState)
        .where(
          and(
            eq(scopeState.scopeKind, "connections"),
            eq(scopeState.scopeKey, plan.scopeKey),
          ),
        )
        .limit(1);
      if (!state?.gaps.length) continue;
      const [choice] = await getDb(tx)
        .select({ actorKind: decision.actorKind, kind: decision.kind })
        .from(decision)
        .where(
          and(
            eq(decision.channel, "assignment"),
            eq(decision.subject, connectionSubject(plan.scopeKey)),
            eq(decision.field, "link"),
          ),
        )
        .orderBy(desc(decision.at), desc(decision.id))
        .limit(1);
      if (
        choice &&
        (choice.actorKind !== "system" || choice.kind !== "release")
      )
        continue;
      const projection = emailLinkDecisionsReadForEmails(
        uuidArrayParam([plan.sourceId]),
      );
      const currentLinks = await getDb(tx)
        .select()
        .from(projection)
        .where(eq(projection.emailId, plan.sourceId));
      if (
        !currentLinks.some(
          (link) =>
            link.id === plan.linkDecisionId &&
            link.active &&
            link.authority === "automatic" &&
            link.decision === "linked" &&
            link.purchaseId === plan.targetId &&
            link.eventId === plan.eventId &&
            link.evidenceChecksum === plan.checksum,
        )
      )
        continue;
      const basis = {
        systemDisposition: {
          kind: "current_email_purchase_link",
          candidateFingerprint: plan.candidateFingerprint,
          linkDecisionId: plan.linkDecisionId,
          eventId: plan.eventId,
          checksum: plan.checksum,
        },
      };
      appendRows.push(
        evidenceRow(connectionEvidence, {
          scopeKey: plan.scopeKey,
          fingerprint: await sha256CanonicalJson({
            scopeKey: plan.scopeKey,
            candidateFingerprint: plan.candidateFingerprint,
            basis,
          }),
          sourceEntity: "email",
          sourceId: plan.sourceId,
          targetEntity: "purchase",
          targetId: plan.targetId,
          candidate: plan.candidate,
          basis,
        }),
      );
      scopes.push({ kind: "connections", key: plan.scopeKey });
    }
    if (appendRows.length) {
      await append(tx, appendRows);
      await reconcileNow(tx, scopes);
    }
  });
}
