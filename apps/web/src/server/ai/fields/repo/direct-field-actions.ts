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
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";

import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { fieldJson, valueKey } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { withEntityWrite } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decodeAuditCursor,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { appendDecisions } from "./append-decisions";
import { assignmentsInForce } from "./field-decisions";
import { fieldPlan } from "./plan";
import { readStoredRows } from "./stored-field";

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
    await appendDecisions(db, actor, [
      { channel: "assignment", kind: "release", subject, field: input.field },
    ]);
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "field_fill",
      entity: input.entity,
      recordId,
      fields: [input.field],
    });
    return { holder: empty ? "open" : "cubby" };
  }
  if (held.has(input.field)) throw new Error("This value was not set by Cubby");
  if (empty) throw new Error("This field holds no value");
  if (input.action === "keep") {
    await appendDecisions(db, actor, [
      {
        channel: "assignment",
        kind: "set",
        subject,
        field: input.field,
        // SAFETY: fill fields store scalars.
        value: value as string,
      },
    ]);
    return { holder: "person" };
  }
  const table = plan.entity.table;
  const undecided = plan.field.undecided;
  await withEntityWrite(db, input.entity, async (tx) => {
    // SAFETY: as above.
    const vetoed = value as string;
    await appendDecisions(tx, actor, [
      { channel: "assignment", kind: "release", subject, field: input.field },
      {
        channel: "veto",
        kind: "veto",
        subject,
        field: input.field,
        value: vetoed,
      },
    ]);
    // The member's own clear: no Cubby provenance on its audit row.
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
  await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "field_fill",
    entity: input.entity,
    recordId,
    fields: [input.field],
  });
  return { holder: "open" };
}
