import { detailBreadcrumbSchema } from "@cubby/schemas/entity-detail-summary";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
} from "@cubby/schemas/identifiers";
import { z } from "zod";

import { listReadRowSchema } from "~/entity/model/list-read-fields";
import {
  getPreloadedEntityDisplayMedia,
  withUniversalEntityMedia,
} from "~/server/entity-kernel/repo/entity-display-image";
import { withRecordEmoji } from "~/server/entity-kernel/repo/entity-emoji-read";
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
import { selectListReadFields } from "~/server/generic/list/repo/list-read-schema";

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
    // `binding.repository.read` already validated each projected field through
    // `list-projection.ts`, and `publicFieldEnvelopeRows` validates the full
    // outward boundary against `binding.schemas.detail`. Project only top-level
    // keys declared on `repositoryDetail` so list-only columns (e.g. Product's
    // `unitPrice`) are stripped identically to `repositoryDetail.parse` without
    // re-validating every nested field value.
    const rawRecord = found.row;
    if (
      typeof rawRecord !== "object" ||
      rawRecord === null ||
      Array.isArray(rawRecord)
    ) {
      throw new Error(
        `Entity ${binding.entity} detail read returned a non-object record`,
      );
    }
    let record: Record<string, unknown>;
    if (binding.schemas.repositoryDetail instanceof z.ZodObject) {
      const source = rawRecord as Record<string, unknown>;
      record = {};
      for (const key of Object.keys(binding.schemas.repositoryDetail.shape)) {
        if (Object.hasOwn(source, key)) record[key] = source[key];
      }
    } else {
      const parsed = binding.schemas.repositoryDetail.parse(rawRecord);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error(
          `Entity ${binding.entity} detail read returned a non-object record`,
        );
      }
      record = parsed as Record<string, unknown>;
    }
    // The breadcrumb reads reference and placement fields, which media and field
    // envelopes never change, so start it immediately and overlap it with both
    // media hydration and field-envelope loading. When the repository read plan
    // already resolved display media and direct attachments for this row,
    // `withUniversalEntityMedia` reuses them without a second DB round trip.
    const preloadedMedia = getPreloadedEntityDisplayMedia(found.row);
    const breadcrumbPromise = detailBreadcrumb(
      context.db,
      binding.entity,
      record,
    );
    breadcrumbPromise.catch(() => {
      // SILENT: surfaced when `Promise.all` awaits `breadcrumbPromise` below;
      // only prevents an unhandled rejection if `withUniversalEntityMedia` throws first.
    });
    const [item] = await withUniversalEntityMedia(
      context.db,
      binding.entity,
      [record],
      true,
      found.fieldReads,
      preloadedMedia,
    );
    const [[enveloped], breadcrumb] = await Promise.all([
      publicFieldEnvelopeRows({
        db: context.db,
        entity: binding.entity,
        schema: binding.schemas.detail,
        rows: [item],
        contexts: found.fieldReads,
      }),
      breadcrumbPromise,
    ]);
    const result =
      enveloped === undefined
        ? null
        : breadcrumb === undefined
          ? enveloped
          : {
              ...enveloped,
              breadcrumb: detailBreadcrumbSchema.parse(breadcrumb),
            };
    // SAFETY: `publicFieldEnvelopeRows` validated the enveloped record against
    // `binding.schemas.detail`; `breadcrumb` is validated above against
    // `detailBreadcrumbSchema` (matching the detail schema's optional breadcrumb).
    return {
      action: "get",
      entity: binding.entity,
      item: result as z.output<S["detail"]> | null,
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
  const preloadedMedia = getPreloadedEntityDisplayMedia(found.row);
  const emojiField = entityKernelFacts[binding.entity].recordEmojiField;
  const rows = projection.some((field) => DETAIL_MEDIA_FIELDS.has(field))
    ? listReadRowsSchema.parse(
        await withUniversalEntityMedia(
          context.db,
          binding.entity,
          [found.row],
          true,
          found.fieldReads,
          preloadedMedia,
        ),
      )
    : emojiField && projection.includes(emojiField)
      ? await withRecordEmoji(context.db, binding.entity, [found.row])
      : [found.row];
  // Ensure every non-omittable requested field was loaded without re-parsing
  // fields that `list-projection.ts` already parsed and `publicFieldEnvelopeRows`
  // validates against `selectedSchema` immediately below.
  const readSchema = binding.repository.scaffold.readSchema;
  for (const row of rows) {
    const required = fields.filter(
      (field) => !readSchema.omittable.has(field) || Object.hasOwn(row, field),
    );
    selectListReadFields(row, required);
  }
  const selectedSchema = selectedFieldEnvelopeSchema(
    binding.schemas.detail,
    fields,
  );
  const [enveloped] = await publicFieldEnvelopeRows({
    db: context.db,
    entity: binding.entity,
    schema: selectedSchema,
    rows,
    contexts: found.fieldReads,
  });
  return {
    action: "get",
    entity: binding.entity,
    item: enveloped ?? null,
  };
}
