/**
 * Member and agent decisions written straight to `Decision` (ADR 0036).
 * Rows append in order and the newest row per `(subject, channel, slot)` is
 * in force, so a release after a set in one call wins.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import type {
  DecisionChannel,
  DecisionKind,
} from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

/** Separates a veto slot's field from its value key. */
const VETO_SEPARATOR = "\u001f";

export type DirectDecision = {
  channel: Extract<DecisionChannel, "assignment" | "veto">;
  kind: Extract<DecisionKind, "set" | "none" | "release" | "veto">;
  subject: string;
  field: string;
  value?: z.JSONType;
  /** The reviewed proposal a decision accepts or rejects. */
  proposalHash?: string | null;
};

const actorKind = (actor: ActorContext) =>
  actor.channel === "system" ? "system" : actor.agentId ? "agent" : "member";

export async function appendDecisions(
  db: Database,
  actor: ActorContext,
  decisions: readonly DirectDecision[],
): Promise<void> {
  if (!decisions.length) return;
  const rows = await Promise.all(
    decisions.map(async (decision) => ({
      id: crypto.randomUUID(),
      channel: decision.channel,
      subject: decision.subject,
      slot:
        decision.channel === "veto"
          ? `${decision.field}${VETO_SEPARATOR}${await sha256CanonicalJson(decision.value ?? null)}`
          : decision.field,
      field: decision.field,
      kind: decision.kind,
      value: decision.value ?? null,
      actorKind: actorKind(actor),
      actorId: actor.agentId ?? actor.userId,
      proposalHash: decision.proposalHash ?? null,
    })),
  );
  // One clock reading per statement; each row's ordinal orders one call's rows.
  await repositoryQueries(db).execute(sql`
    WITH base AS MATERIALIZED (SELECT clock_timestamp() AS at)
    INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, "actorKind", "actorId", "proposalHash", at)
    SELECT d.id, d.channel, d.subject, d.slot, d.field, d.kind, d.value, d."actorKind", d."actorId", d."proposalHash",
      base.at + d.ord * interval '1 microsecond'
    FROM base, ROWS FROM (jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS (
      id uuid, channel text, subject text, slot text, field text, kind text, value jsonb,
      "actorKind" text, "actorId" text, "proposalHash" text))
      WITH ORDINALITY AS d(id, channel, subject, slot, field, kind, value, "actorKind", "actorId", "proposalHash", ord)`);
}
