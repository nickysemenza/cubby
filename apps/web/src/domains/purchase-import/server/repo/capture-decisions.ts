import type { ActorContext } from "@cubby/schemas/context";
import { and, desc, eq } from "drizzle-orm";

import { orderEventKey } from "~/domains/purchase-money/server/repo/order-evidence";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

export type CaptureDecisionInput = {
  channel: "assignment";
  kind: "set";
  subject: string;
  field: string;
  value: typeof decision.$inferInsert.value;
};

/**
 * Where a held Browser Companion capture parks its assignment decisions (its
 * VendorAccount above all). The subject names no order scope, so a held clip
 * never decides ownership for independent evidence of the same order; the
 * member's release moves them onto the order (see
 * {@link releaseHeldCaptureDecisions}).
 */
export const heldDecisionSubject = (observationId: string) =>
  `browserReviewHold:${observationId}`;

/**
 * Record a released capture's parked decisions on its order scope, as a
 * non-held capture would have at ingestion. Runs under the release's
 * transaction, before the observation settles.
 */
export async function releaseHeldCaptureDecisions(
  tx: Database,
  actor: ActorContext,
  observation: typeof sourceOrderObservation.$inferSelect,
): Promise<void> {
  const parked = await repositoryQueries(tx)
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        eq(decision.subject, heldDecisionSubject(observation.id)),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
  const event = orderEventKey(observation);
  const latest = new Map<string, (typeof parked)[number]>();
  for (const row of parked) {
    const field = row.field ?? row.slot;
    if (!latest.has(field)) latest.set(field, row);
  }
  await insertCaptureDecisions(
    tx,
    actor,
    [...latest].flatMap(([field, row]) =>
      row.kind === "set"
        ? [
            {
              channel: "assignment" as const,
              kind: "set" as const,
              subject:
                field === "purchaseId" ? event : `purchaseEvent:${event}`,
              field,
              value: row.value,
            },
          ]
        : [],
    ),
  );
}

export function decisionActorFields(actor: ActorContext) {
  return {
    actorKind:
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const),
    actorId: actor.agentId ?? actor.userId,
  };
}

export async function insertCaptureDecisions(
  tx: Database,
  actor: ActorContext,
  entries: readonly CaptureDecisionInput[],
) {
  if (entries.length === 0) return;
  const { actorKind, actorId } = decisionActorFields(actor);
  await repositoryQueries(tx)
    .insert(decision)
    .values(
      entries.map((entry) => ({
        channel: entry.channel,
        kind: entry.kind,
        subject: entry.subject,
        slot: entry.field,
        field: entry.field,
        other: null,
        value: entry.value,
        actorKind,
        actorId,
      })),
    );
}
