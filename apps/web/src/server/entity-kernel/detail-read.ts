import { entityInspectorMetadata } from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
} from "@cubby/schemas/identifiers";
import { z } from "zod";

import { listReadRowSchema } from "~/entity/model/list-read-fields";
import { withUniversalEntityMedia } from "~/server/entity-kernel/repo/entity-display-image";
import { withRecordEmoji } from "~/server/entity-kernel/repo/entity-emoji";
import {
  describeUnresolvableCode,
  isShortcodeEntity,
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import {
  publicFieldEnvelopeRows,
  selectedFieldEnvelopeSchema,
} from "~/server/generic/derived/repo/public-read";
import { detailBreadcrumb } from "~/server/generic/entity-detail/repo/detail-breadcrumb";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { validateListReadRows } from "~/server/generic/list/repo/list-read-schema";

import type {
  EntityBindingSchemas,
  EntityKernelContext,
  EntityKernelReadBinding,
} from "./adapter";
import type { EntityKernelEntity } from "./contracts";
import { parseSchema } from "./list-input";
import { loadEntityReadBinding } from "./read-binding";

const listReadRowsSchema = z.array(listReadRowSchema);

const DETAIL_MEDIA_FIELDS = new Set([
  "displayImages",
  "images",
  "labelImages",
  "attachments",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Read one live record by code with absorbed-code fallback (ADR 0029 section 9). */
async function readDetailRow<
  const E extends EntityKernelEntity,
  const S extends EntityBindingSchemas,
>(
  binding: Pick<
    EntityKernelReadBinding<E, S>,
    "entity" | "schemas" | "repository"
  >,
  context: EntityKernelContext,
  input: { id: string; missing: "error" | "null" },
  projection?: readonly string[],
) {
  const id = parseSchema<S["id"], string>(binding.schemas.id, input.id);
  let page = await binding.repository.read(context, [id], projection);
  if (page.data[0] === undefined && isShortcodeEntity(binding.entity)) {
    const survivor = UUID.test(input.id)
      ? await resolveEntityIdentityById(context.db, input.id)
      : await resolveEntityIdentity(context.db, input.id);
    if (
      survivor.state === "redirected" &&
      survivor.canonicalDeletedAt === null &&
      survivor.kind === binding.entity
    )
      page = await binding.repository.read(
        context,
        [
          parseSchema<S["id"], string>(
            binding.schemas.id,
            survivor.canonicalShortcode,
          ),
        ],
        projection,
      );
  }
  const [row] = page.data;
  if (row === undefined) {
    const missingMessage = isShortcodeEntity(binding.entity)
      ? await describeUnresolvableCode(context.db, binding.entity, input.id)
      : null;
    if (input.missing !== "null")
      throw createAppError(
        ENTITY_NOT_FOUND_REASON[binding.entity],
        missingMessage ??
          `${ENTITY_LABEL[binding.entity]} ${input.id} not found`,
      );
    return null;
  }
  return { row, fieldReads: page.fieldReads };
}

/** Complete commands and lazy detail reads share every get stage and validator. */
export function defineEntityGet<
  const E extends EntityKernelEntity,
  const S extends EntityBindingSchemas,
>(
  binding: Pick<
    EntityKernelReadBinding<E, S>,
    "entity" | "schemas" | "repository"
  >,
) {
  return async (
    context: EntityKernelContext,
    input: { id: string; missing: "error" | "null" },
  ): Promise<{
    action: "get";
    entity: E;
    item: z.output<S["detail"]> | null;
  }> => {
    const found = await readDetailRow(binding, context, input);
    if (found === null) {
      return {
        action: "get",
        entity: binding.entity,
        item: null,
      };
    }
    const record = binding.schemas.repositoryDetail.parse(found.row);
    if (typeof record !== "object" || record === null) {
      throw new Error(
        `Entity ${binding.entity} detail read returned a non-object record`,
      );
    }
    // The breadcrumb reads reference and placement fields, which media
    // never changes, so both start together and share round trips. The
    // page's field contexts carry the storage id media would otherwise resolve.
    const [[item], breadcrumb] = await Promise.all([
      withUniversalEntityMedia(
        context.db,
        binding.entity,
        [record],
        true,
        found.fieldReads,
      ),
      detailBreadcrumb(context.db, binding.entity, record),
    ]);
    const media = {
      ...item,
      ...(breadcrumb === undefined ? {} : { breadcrumb }),
    };
    const [enveloped] = await publicFieldEnvelopeRows({
      db: context.db,
      entity: binding.entity,
      schema: binding.schemas.detail,
      rows: [media],
      contexts: found.fieldReads,
    });
    // SAFETY: `publicFieldEnvelopeRows` validated the enveloped record against
    // `binding.schemas.detail`; re-parsing here would repeat that full validation.
    return {
      action: "get",
      entity: binding.entity,
      item: (enveloped ?? null) as z.output<S["detail"]> | null,
    };
  };
}

/**
 * Narrow detail read for selected fields (MCP `summary`, `compact`, `fields`):
 * reads only the repository projection for `fields`, skipping unrequested
 * bindings, breadcrumbs, and media hydration. Returns `null` when the entity's
 * detail schema does not publish field envelopes so callers fall back cleanly.
 */
export async function getEntityFields(
  context: EntityKernelContext,
  entity: EntityKernelEntity,
  input: { id: string; missing: "error" | "null" },
  fields: readonly string[],
): Promise<{
  action: "get";
  entity: EntityKernelEntity;
  item: unknown;
} | null> {
  const binding = await loadEntityReadBinding(entity);
  if (
    !(binding.schemas.detail instanceof z.ZodObject) ||
    !(binding.schemas.detail.shape.fields instanceof z.ZodObject)
  ) {
    return null;
  }
  const projection = selectedListProjection(
    binding.repository.scaffold.readSchema,
    fields,
  );
  const found = await readDetailRow(binding, context, input, projection);
  if (found === null) {
    return { action: "get", entity: binding.entity, item: null };
  }
  const emojiField = entityInspectorMetadata[binding.entity].recordEmojiField;
  const rows = projection.some((field) => DETAIL_MEDIA_FIELDS.has(field))
    ? listReadRowsSchema.parse(
        await withUniversalEntityMedia(
          context.db,
          binding.entity,
          [found.row],
          true,
          found.fieldReads,
        ),
      )
    : emojiField && projection.includes(emojiField)
      ? await withRecordEmoji(context.db, binding.entity, [found.row])
      : [found.row];
  const selected = validateListReadRows(
    binding.repository.scaffold.readSchema,
    rows,
    fields,
  );
  const selectedSchema = selectedFieldEnvelopeSchema(
    binding.schemas.detail,
    fields,
  );
  const [enveloped] = await publicFieldEnvelopeRows({
    db: context.db,
    entity: binding.entity,
    schema: selectedSchema,
    rows: selected,
    contexts: found.fieldReads,
  });
  return {
    action: "get",
    entity: binding.entity,
    item: enveloped ?? null,
  };
}
