import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { ENTITY_LABEL } from "@cubby/schemas/identifiers";
import { z } from "zod";

import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import type { EntityKernelEntity } from "./contracts";
import { lockMutationReceiptFields } from "./repo/mutation-receipt";

// Admission requires the detail and the locked row to expose the same authored
// values. A row lock alone does not protect fields managed by other writers.
function guardedEditor(entity: EntityKernelEntity): entity is "price" {
  return entity === "price";
}

const revisionFields = (entity: "price") => entityFieldModels[entity].update;
const revisionIdentity = z.looseObject({
  id: z.string(),
  updatedAt: z.union([
    z.date(),
    z.iso.datetime({ offset: true }).pipe(z.coerce.date()),
    // PostgreSQL's timestamp column stores UTC without a zone. Its JSON form
    // needs the UTC marker that the regular column decoder already supplies.
    z.iso.datetime({ local: true }).transform((value) => new Date(`${value}Z`)),
  ]),
});

/** Derive an editor revision from a complete, validated server detail. */
export async function editorRevision(
  entity: EntityKernelEntity,
  detail: unknown,
): Promise<string | undefined> {
  if (!guardedEditor(entity)) return undefined;
  const { id, updatedAt, ...fields } = revisionIdentity.parse(detail);
  const values = Object.fromEntries(
    revisionFields(entity).map((field) => {
      const value = fields[field];
      if (value === undefined)
        throw new Error(`Missing ${entity} editor revision field ${field}`);
      return [field, value];
    }),
  );
  return `1.${await sha256CanonicalJson(jsonSnapshot.parse([entity, id, updatedAt, values]))}`;
}

export function prepareEditorRevisionCheck(
  entity: EntityKernelEntity,
  id: string,
  expectedRevision: string | undefined,
) {
  if (expectedRevision === undefined) return undefined;
  if (!guardedEditor(entity))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${ENTITY_LABEL[entity]} does not support editor revisions.`,
    );
  return async (db: Database): Promise<void> => {
    const current = await lockMutationReceiptFields(db, entity, id, [
      ...revisionFields(entity),
      "updatedAt",
    ]);
    if (
      !current ||
      (await editorRevision(entity, current)) !== expectedRevision
    )
      throw createAppError(
        "RECORD_EDIT_STALE",
        `${ENTITY_LABEL[entity]} changed or is no longer available. Reload it before saving.`,
      );
  };
}
