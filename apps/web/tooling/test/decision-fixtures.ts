/**
 * Test-only `Decision` rows in the stored shape every channel's readers use
 * (ADR 0036). Production writes go through their domain writers; integration
 * tests seed identity, assignment, veto and rejection rows directly.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { sql } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import type { decision } from "~/server/db/schema";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

type DecisionRow = typeof decision.$inferSelect;

export type DecisionFixture = {
  channel: DecisionRow["channel"];
  kind: DecisionRow["kind"];
  subject: string;
  /** A field for assignments and vetoes; the other subject for identity. */
  field?: string | null;
  value?: z.JSONType;
  proposalHash?: string | null;
};

const VETO_SEPARATOR = "\u001f";

const actorKind = (actor: ActorContext) =>
  actor.channel === "system" ? "system" : actor.agentId ? "agent" : "member";

async function slotOf(entry: DecisionFixture) {
  switch (entry.channel) {
    case "assignment":
      if (!entry.field) throw new Error("An assignment names its field");
      return { subject: entry.subject, slot: entry.field, other: null };
    case "veto":
      if (!entry.field) throw new Error("A veto names its field");
      return {
        subject: entry.subject,
        slot: `${entry.field}${VETO_SEPARATOR}${await sha256CanonicalJson(entry.value ?? null)}`,
        other: null,
      };
    case "identity": {
      if (!entry.field) throw new Error("An identity names two subjects");
      const [subject, other] = [entry.subject, entry.field].sort();
      return { subject: subject!, slot: other!, other: other! };
    }
    case "rejection":
      return { subject: entry.subject, slot: "", other: null };
  }
}

/** Appends decisions in order; the newest row per slot is in force. */
export async function appendDecisionFixtures(
  db: Database,
  actor: ActorContext,
  decisions: readonly DecisionFixture[],
): Promise<void> {
  if (!decisions.length) return;
  const rows = await Promise.all(
    decisions.map(async (entry) => ({
      id: crypto.randomUUID(),
      channel: entry.channel,
      ...(await slotOf(entry)),
      field: entry.channel === "identity" ? null : (entry.field ?? null),
      kind: entry.kind,
      value: entry.value ?? null,
      actorKind: actorKind(actor),
      actorId: actor.agentId ?? actor.userId,
      proposalHash: entry.proposalHash ?? null,
    })),
  );
  await getDb(db).execute(sql`
    WITH base AS MATERIALIZED (SELECT clock_timestamp() AS at)
    INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, other, "actorKind", "actorId", "proposalHash", at)
    SELECT d.id, d.channel, d.subject, d.slot, d.field, d.kind, d.value, d.other, d."actorKind", d."actorId", d."proposalHash",
      base.at + d.ord * interval '1 microsecond'
    FROM base, ROWS FROM (jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS (
      id uuid, channel text, subject text, slot text, field text, kind text, value jsonb,
      other text, "actorKind" text, "actorId" text, "proposalHash" text))
      WITH ORDINALITY AS d(id, channel, subject, slot, field, kind, value, other,
        "actorKind", "actorId", "proposalHash", ord)`);
}
