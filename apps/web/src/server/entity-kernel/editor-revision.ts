import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import { ENTITY_LABEL } from "@cubby/schemas/identifiers";
import { shipmentExtraTrackingNumbers } from "@cubby/schemas/shipment-fields";
import { z } from "zod";

import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import type { EntityKernelEntity } from "./contracts";
import { entityMetadataLoaders } from "./metadata/loaders";
import { loadShipmentIdentityGuard } from "./plugins";
import { lockMutationReceiptFields } from "./repo/mutation-receipt";

// Admission requires the detail and the locked row to expose the same authored
// values. A row lock alone does not protect fields managed by other writers.
function guardedEditor(
  entity: EntityKernelEntity,
): entity is "price" | "shipment" | "purchase" {
  return entity === "price" || entity === "shipment" || entity === "purchase";
}

const shipmentTrackingFields = ["trackingNumber", "extraTrackingNumbers"];
const historicalReferences = {
  price: [],
  shipment: ["carrierId"],
  purchase: ["vendorId", "purchaserOverrideId"],
};

async function editorFields(entity: "price" | "shipment" | "purchase") {
  const { editIntents } = await entityMetadataLoaders[entity]();
  if (!editIntents?.update.length)
    throw new Error(`Missing ${entity} update intents for editor revisions`);
  const editable = new Set(
    editIntents.update.flatMap((intent) => editIntents.fields[intent] ?? []),
  );
  const compare = [...editable];
  if (entity === "shipment") compare.push(...shipmentTrackingFields);
  return { editable, compare };
}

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
  const { compare } = await editorFields(entity);
  return revisionDigest(entity, detail, compare);
}

function revisionValue(field: string, value: unknown) {
  if (field !== "extraTrackingNumbers") return value;
  // The carrier edit can absorb an extra tracking reference into the primary
  // one. Bind the reference identities without binding their display names.
  return shipmentExtraTrackingNumbers
    .parse(value)
    .map(({ carrierId, trackingNumber }) => ({ carrierId, trackingNumber }));
}

async function revisionDigest(
  entity: EntityKernelEntity,
  detail: unknown,
  keys: readonly string[],
) {
  const { id, updatedAt, ...fields } = revisionIdentity.parse(detail);
  const values = Object.fromEntries(
    keys.map((field) => {
      const assignment = fieldEnvelopeFor(detail, field)?.current.assignment;
      // Governed detail fields publish the stored assignment separately from
      // inherited or cached results. The locked receipt supplies flat values.
      let value = fields[field];
      if (assignment)
        value = assignment.kind === "value" ? assignment.value : null;
      if (value === undefined)
        throw new Error(`Missing ${entity} editor revision field ${field}`);
      return [field, revisionValue(field, value)];
    }),
  );
  return `1.${await sha256CanonicalJson(jsonSnapshot.parse([entity, id, updatedAt, values]))}`;
}

export async function prepareEditorRevisionCheck(
  entity: EntityKernelEntity,
  id: string,
  expectedRevision: string | undefined,
  submitted: Readonly<Record<string, unknown>>,
) {
  if (expectedRevision === undefined) return undefined;
  if (!guardedEditor(entity))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${ENTITY_LABEL[entity]} does not support editor revisions.`,
    );
  const { editable, compare } = await editorFields(entity);
  if (
    Object.entries(submitted).some(
      ([field, value]) => value !== undefined && !editable.has(field),
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `The ${ENTITY_LABEL[entity]} editor revision only covers fields in its edit form.`,
    );
  const shipment =
    entity === "shipment" ? await loadShipmentIdentityGuard() : undefined;
  return async (db: Database): Promise<void> => {
    // The kernel already holds the entity's money lock here. Shipment identity
    // edits take the Shipment advisory lock before locking any Shipment rows.
    await shipment?.lockShipmentWrites(db);
    const current = await lockMutationReceiptFields(
      db,
      entity,
      id,
      [...compare, "updatedAt"],
      historicalReferences[entity],
    );
    if (
      !current ||
      (await revisionDigest(entity, current, compare)) !== expectedRevision
    )
      throw createAppError(
        "RECORD_EDIT_STALE",
        `${ENTITY_LABEL[entity]} changed or is no longer available. Reload it before saving.`,
      );
  };
}
