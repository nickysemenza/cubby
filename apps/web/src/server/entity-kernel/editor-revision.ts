import {
  entityFieldByKey,
  entityFieldModels,
} from "@cubby/schemas/entity-fields";
import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import { ENTITY_LABEL } from "@cubby/schemas/identifiers";
import { shipmentExtraTrackingNumbers } from "@cubby/schemas/shipment-fields";
import { z } from "zod";

import { hasEditorRevision } from "~/entity/model/read-presentation";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import type { EntityKernelEntity } from "./contracts";
import { entityMetadataLoaders } from "./metadata/loaders";
import { loadShipmentIdentityGuard } from "./plugins";
import { readPurchaseAttachmentOrder } from "./repo/direct-attachment-order";
import {
  lockMutationReceiptFields,
  readEditorReceiptFields,
} from "./repo/mutation-receipt";

const shipmentTrackingFields = ["trackingNumber", "extraTrackingNumbers"];
const purchaseGalleryChanges = ["removeImageIds", "imageOrder"];
const historicalReferences: Partial<
  Record<EntityKernelEntity, readonly string[]>
> = {
  price: [],
  shipment: ["carrierId"],
  purchase: ["vendorId", "purchaserOverrideId"],
};
// These editors persist their whole form on the record row, and their writers
// need no preceding lock. Compare reference identities even for a retired
// target so a hidden foreign key cannot compare equal to an empty picker.
function readsStoredField(entity: EntityKernelEntity, key: string) {
  const field = entityFieldByKey(entity, key);
  return (
    field &&
    (field.readKey ?? field.key) === key &&
    !field.reference?.multiple &&
    entityFieldModels[entity].storage.some(
      (column) => column.key === key && column.column === key,
    )
  );
}

async function editorFields(entity: EntityKernelEntity) {
  if (!hasEditorRevision(entity)) return undefined;
  const { editIntents } = await entityMetadataLoaders[entity]();
  if (!editIntents?.update.length)
    throw new Error(`Missing ${entity} update intents for editor revisions`);
  const editable = new Set(
    editIntents.update.flatMap((intent) => editIntents.fields[intent] ?? []),
  );
  const compare = [...editable];
  // Gallery commands are inputs, not stored scalar fields. An append uses the
  // current gallery. Removal and reorder also require its opening revision.
  if (entity === "purchase") {
    for (const key of ["pendingImageIds", ...purchaseGalleryChanges])
      editable.add(key);
  }
  if (historicalReferences[entity] === undefined) {
    const unsupported = compare.find((key) => !readsStoredField(entity, key));
    if (unsupported !== undefined)
      throw new Error(
        `Expected ${entity}.${unsupported} to read its own stored field`,
      );
  }
  if (entity === "shipment") compare.push(...shipmentTrackingFields);
  return { editable, compare };
}

const revisionInstant = z.union([
  z.date(),
  z.iso.datetime({ offset: true }).pipe(z.coerce.date()),
  // PostgreSQL's timestamp column stores UTC without a zone. Its JSON form
  // needs the UTC marker that the regular column decoder already supplies.
  z.iso.datetime({ local: true }).transform((value) => new Date(`${value}Z`)),
]);
const revisionIdentity = z.looseObject({
  id: z.string(),
  updatedAt: revisionInstant,
});

/** Derive an editor revision from a complete, validated server detail. */
export async function editorRevision(
  entity: EntityKernelEntity,
  detail: unknown,
  native = false,
): Promise<string | undefined> {
  const fields = await editorFields(entity);
  if (!fields) return undefined;
  const scalar = await revisionDigest(entity, detail, fields.compare);
  if (entity !== "purchase" || !native) return scalar;
  const { attachments } = z
    .object({
      attachments: z.array(z.object({ id: z.string() })),
    })
    .parse(detail);
  const gallery = await sha256CanonicalJson(attachments.map(({ id }) => id));
  return `${scalar}.${gallery}`;
}

/** Call within the list's read snapshot so the tokens describe the shown rows. */
export async function listEditorRevisions(
  db: Database,
  entity: EntityKernelEntity,
  shortcodes: readonly string[],
) {
  const fields = await editorFields(entity);
  if (!fields || !shortcodes.length) return new Map<string, string>();
  const rows = await readEditorReceiptFields(
    db,
    entity,
    shortcodes,
    [...fields.compare, "updatedAt"],
    historicalReferences[entity],
  );
  return new Map(
    await Promise.all(
      rows.map(
        async (row) =>
          [row.id, await revisionDigest(entity, row, fields.compare)] as const,
      ),
    ),
  );
}

function revisionValue(
  entity: EntityKernelEntity,
  field: string,
  value: unknown,
) {
  if (value !== null && entityFieldByKey(entity, field)?.kind === "timestamp")
    return revisionInstant.parse(value);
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
      return [field, revisionValue(entity, field, value)];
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
  const fields = await editorFields(entity);
  if (!fields)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${ENTITY_LABEL[entity]} does not support editor revisions.`,
    );
  const { editable, compare } = fields;
  if (
    Object.entries(submitted).some(
      ([field, value]) => value !== undefined && !editable.has(field),
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `The ${ENTITY_LABEL[entity]} editor revision only covers fields in its edit form.`,
    );
  const galleryToken =
    entity === "purchase"
      ? /^(?<scalar>1\.[0-9a-f]{64})\.(?<gallery>[0-9a-f]{64})$/u.exec(
          expectedRevision,
        )?.groups
      : undefined;
  const { scalar = expectedRevision, gallery } = galleryToken ?? {};
  const checksGallery =
    entity === "purchase" &&
    purchaseGalleryChanges.some((field) => submitted[field] !== undefined);
  if (checksGallery && !gallery)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Open this Purchase again before removing or reordering its photos.",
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
    if (!current || (await revisionDigest(entity, current, compare)) !== scalar)
      throw createAppError(
        "RECORD_EDIT_STALE",
        `${ENTITY_LABEL[entity]} changed or is no longer available. Reload it before saving.`,
      );
    if (checksGallery) {
      const attachmentIds = await readPurchaseAttachmentOrder(db, id);
      if ((await sha256CanonicalJson(attachmentIds)) !== gallery)
        throw createAppError(
          "RECORD_EDIT_STALE",
          "Purchase photos changed. Reload the record to review the current order before saving.",
        );
    }
  };
}
