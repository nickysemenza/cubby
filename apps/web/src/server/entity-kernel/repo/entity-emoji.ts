import { auditEntitySchema } from "@cubby/schemas/audit";
import type { ActorContext } from "@cubby/schemas/context";
import { recordEmojiInput } from "@cubby/schemas/emoji";
import type { Entity } from "@cubby/schemas/entity";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { settleFieldEdits } from "~/server/ai/fields/repo/field-decisions";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { recordEmojiByCode } from "~/server/entity-kernel/repo/entity-emoji-read";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

/** Every new identity write uses the shared emoji validation. */
export function normalizeRecordEmoji(entity: Entity, input: unknown) {
  const data = z.record(z.string(), z.unknown()).parse(input);
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field) return data;
  if (!Object.hasOwn(data, field)) return data;
  return { ...data, [field]: recordEmojiInput.parse(data[field]) };
}

/** The kernel owns identity persistence independently of repository domain patches. */
export function repositoryRecordInput(entity: Entity, input: unknown) {
  const data = { ...z.record(z.string(), z.unknown()).parse(input) };
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field) return data;
  delete data[field];
  return data;
}

/**
 * Write a record's emoji. Where Cubby may also fill it, the write is recorded
 * as the actor's Decision too, so the async fill job leaves it alone.
 * Returns the parsed change so update callers can reuse it for auditing.
 */
export async function writeRecordEmoji(
  db: Database,
  actor: ActorContext,
  entity: keyof typeof SHORTCODE_TABLE,
  id: string,
  input: unknown,
  previous: string | null = null,
): Promise<{ field: string; value: string | null } | null> {
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field) return null;
  const data = z.record(z.string(), z.unknown()).parse(input);
  if (!Object.hasOwn(data, field)) return null;
  const value = recordEmojiInput.parse(data[field]);
  const table = SHORTCODE_TABLE[entity];
  await unwrapDb(db).execute(
    sql`UPDATE ${table} SET ${sql.identifier(field)} = ${value} WHERE ${table.id} = ${id} AND ${notDeleted(table)}`,
  );
  const plan = fieldsPlanOf(entity);
  if (previous !== value && plan?.writes.includes(field))
    await settleFieldEdits(db, actor, plan, id, {
      [field]: { from: previous, to: value },
    });
  return { field, value };
}

export async function recordEmojiBeforeUpdate(
  db: Database,
  entity: keyof typeof SHORTCODE_TABLE,
  code: string,
  input: unknown,
) {
  const field = entityKernelFacts[entity].recordEmojiField;
  if (
    !field ||
    !Object.hasOwn(z.record(z.string(), z.unknown()).parse(input), field)
  )
    return undefined;
  return (await recordEmojiByCode(db, entity, [code])).get(code);
}
export async function auditRecordEmoji(
  db: Database,
  actor: ActorContext,
  entity: keyof typeof SHORTCODE_TABLE,
  id: string,
  previous: string | null | undefined,
  written: { field: string; value: string | null } | null,
) {
  if (!written || previous === undefined) return;
  if (written.value !== previous)
    await logAuditEntry(db, actor, {
      entityKind: auditEntitySchema.parse(entity),
      entityId: id,
      action: "update",
      changes: { [written.field]: { from: previous, to: written.value } },
    });
}

/** A full-record edit may retain an unchanged legacy mark while editing another field. */
export async function normalizeSavedRecordEmoji(
  db: Database,
  entity: keyof typeof SHORTCODE_TABLE,
  code: string,
  input: unknown,
) {
  const data = z.record(z.string(), z.unknown()).parse(input);
  const field = entityKernelFacts[entity].recordEmojiField;
  if (!field || !Object.hasOwn(data, field)) return data;
  const value = recordEmojiInput.safeParse(data[field]);
  if (value.success) return { ...data, [field]: value.data };
  const previous = await recordEmojiBeforeUpdate(db, entity, code, {
    [field]: data[field],
  });
  if (previous === data[field]) {
    delete data[field];
    return data;
  }
  throw value.error;
}
