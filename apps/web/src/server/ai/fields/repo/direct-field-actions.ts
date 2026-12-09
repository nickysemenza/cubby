/**
 * Keep, "Wrong, clear it" and "Let Cubby decide" (ADR 0028 item 4) without
 * the kernel (ADR 0036). Keep records the shown value as the member's
 * assignment; Wrong releases any assignment, vetoes Cubby's value and clears
 * the column to its undecided value; Let Cubby decide releases a person's
 * assignment, after which the `fields` job may fill the field again.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import {
  fieldAuthorityActionInput,
  type fieldAuthorityActionOut,
} from "@cubby/schemas/field-authority";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { recordScopeKey } from "@cubby/schemas/kernel/capability";
import type {
  DecisionChannel,
  DecisionKind,
} from "@cubby/schemas/kernel/stage";
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";

import { fieldJson, valueKey } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decodeAuditCursor,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

import { assignmentsInForce } from "./field-decisions";
import { fieldPlan } from "./plan";
import { readStoredRows } from "./stored-field";

/** Separates a veto slot's field from its value key, as the kernel stores it. */
const VETO_SEPARATOR = "\u001f";

type DirectDecision = {
  channel: Extract<DecisionChannel, "assignment" | "veto">;
  kind: Extract<DecisionKind, "set" | "release" | "veto">;
  field: string;
  value?: string;
};

const actorKind = (actor: ActorContext) =>
  actor.channel === "system" ? "system" : actor.agentId ? "agent" : "member";

/** Append decisions in order; the newest row per slot is in force. */
async function appendDecisions(
  db: Database,
  actor: ActorContext,
  subject: string,
  decisions: readonly DirectDecision[],
): Promise<void> {
  const rows = await Promise.all(
    decisions.map(async (decision) => ({
      id: crypto.randomUUID(),
      channel: decision.channel,
      subject,
      slot:
        decision.channel === "veto"
          ? `${decision.field}${VETO_SEPARATOR}${await sha256CanonicalJson(decision.value ?? null)}`
          : decision.field,
      field: decision.field,
      kind: decision.kind,
      value: decision.value ?? null,
      actorKind: actorKind(actor),
      actorId: actor.agentId ?? actor.userId,
    })),
  );
  // One clock reading per statement; each row's ordinal orders one call's rows.
  await repositoryQueries(db).execute(sql`
    WITH base AS MATERIALIZED (SELECT clock_timestamp() AS at)
    INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, "actorKind", "actorId", at)
    SELECT d.id, d.channel, d.subject, d.slot, d.field, d.kind, d.value, d."actorKind", d."actorId",
      base.at + d.ord * interval '1 microsecond'
    FROM base, ROWS FROM (jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS (
      id uuid, channel text, subject text, slot text, field text, kind text, value jsonb,
      "actorKind" text, "actorId" text))
      WITH ORDINALITY AS d(id, channel, subject, slot, field, kind, value, "actorKind", "actorId", ord)`);
}

export async function applyDirectFieldAuthorityAction(
  db: Database,
  actor: ActorContext,
  raw: z.input<typeof fieldAuthorityActionInput>,
): Promise<z.output<typeof fieldAuthorityActionOut>> {
  const input = fieldAuthorityActionInput.parse(raw);
  const plan = fieldPlan(input.entity, input.field);
  if (!plan)
    throw new Error(`${input.entity}.${input.field} is not a suggested field`);
  const recordId = await resolveLiveShortcode(db, input.id, input.entity);
  if (!recordId) throw new Error(`Record not found: ${input.id}`);
  const [held, storedRows] = await Promise.all([
    assignmentsInForce(db, plan.entity.entity, recordId, [input.field]),
    readStoredRows(db, plan.entity, [recordId], [input.field]),
  ]);
  const value = storedRows.get(recordId)?.[input.field] ?? null;
  if (input.suggestionId) {
    const cursor = decodeAuditCursor(input.suggestionId);
    const audited = await repositoryQueries(db).execute<{ value: unknown }>(sql`
      SELECT changes->${input.field}->'to' AS value FROM "AuditLog"
      WHERE id=${cursor.id}::uuid AND "entityKind"=${input.entity} AND "entityId"=${recordId}::uuid
        AND provenance->${"scope"}->>${"kind"}=${"fields"}`);
    if (
      !audited.rows.length ||
      valueKey(audited.rows[0]!.value) !== valueKey(fieldJson(value))
    )
      throw new Error("Cubby has revised this value since this change");
  }
  const empty = undecidedFieldValue(input.entity, input.field, value);
  const subject = recordScopeKey(input.entity, recordId);
  if (input.action === "release") {
    if (!held.has(input.field))
      throw new Error("Only a person's value can be handed to Cubby");
    if (plan.field.apply !== "auto")
      throw new Error("Cubby does not decide this field on its own");
    if (plan.field.fillOnly)
      throw new Error("Cubby only fills this field; it never revises it");
    await appendDecisions(db, actor, subject, [
      { channel: "assignment", kind: "release", field: input.field },
    ]);
    return { holder: empty ? "open" : "cubby" };
  }
  if (held.has(input.field)) throw new Error("This value was not set by Cubby");
  if (empty) throw new Error("This field holds no value");
  if (input.action === "keep") {
    await appendDecisions(db, actor, subject, [
      {
        channel: "assignment",
        kind: "set",
        field: input.field,
        // SAFETY: fill fields store scalars.
        value: value as string,
      },
    ]);
    return { holder: "person" };
  }
  const table = plan.entity.table;
  const undecided = plan.field.undecided;
  await withTransactionDatabase(db, async (tx) => {
    // SAFETY: as above.
    const vetoed = value as string;
    await appendDecisions(tx, actor, subject, [
      { channel: "assignment", kind: "release", field: input.field },
      { channel: "veto", kind: "veto", field: input.field, value: vetoed },
    ]);
    // The member's own clear: no Cubby provenance on its audit row.
    await withKernelApply(null, async () => {
      // SAFETY: the plan lists only columns of this table.
      await repositoryQueries(tx)
        .update(table)
        .set({ [input.field]: undecided } as never)
        .where(eq(table.id, recordId));
      if (isAuditableEntity(input.entity))
        await logAuditEntry(tx, actor, {
          entityKind: input.entity,
          entityId: recordId,
          action: "update",
          changes: { [input.field]: { from: fieldJson(value), to: undecided } },
        });
    });
  });
  return { holder: "open" };
}
