import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
} from "@cubby/schemas/identifiers";
import { z } from "zod";

import { withUniversalEntityMedia } from "~/server/entity-kernel/repo/entity-display-image";
import {
  describeUnresolvableCode,
  isShortcodeEntity,
} from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { detailBreadcrumb } from "~/server/generic/entity-detail/repo/detail-breadcrumb";
import { resolveForRead } from "~/server/kernel/identity";

import type {
  EntityBindingSchemas,
  EntityKernelContext,
  EntityKernelReadBinding,
} from "./adapter";
import type { EntityKernelEntity } from "./contracts";
import { parseSchema } from "./list-input";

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
  const resultSchema = z.object({
    action: z.literal("get"),
    entity: z.literal(binding.entity),
    item: z.nullable<S["detail"]>(binding.schemas.detail),
  });
  return async (
    context: EntityKernelContext,
    input: { id: string; missing: "error" | "null" },
  ) => {
    const id = parseSchema<S["id"], string>(binding.schemas.id, input.id);
    // An absorbed code opens its survivor (ADR 0029 section 9); a deleted
    // code is not found, and the message says why.
    let page = await binding.repository.read(context, [id]);
    if (page.data[0] === undefined && isShortcodeEntity(binding.entity)) {
      const survivor = await resolveForRead(context.db, input.id);
      if (survivor?.absorbed && survivor.entity === binding.entity)
        page = await binding.repository.read(context, [
          parseSchema<S["id"], string>(binding.schemas.id, survivor.shortcode),
        ]);
    }
    const [row] = page.data;
    const record =
      row === undefined ? null : binding.schemas.repositoryDetail.parse(row);
    const missingMessage =
      row === undefined && isShortcodeEntity(binding.entity)
        ? await describeUnresolvableCode(context.db, binding.entity, input.id)
        : null;
    if (record === null || record === undefined) {
      if (input.missing !== "null")
        throw createAppError(
          ENTITY_NOT_FOUND_REASON[binding.entity],
          missingMessage ??
            `${ENTITY_LABEL[binding.entity]} ${input.id} not found`,
        );
      return resultSchema.parse({
        action: "get",
        entity: binding.entity,
        item: null,
      });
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
        page.fieldReads,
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
      contexts: page.fieldReads,
    });
    return resultSchema.parse({
      action: "get",
      entity: binding.entity,
      item: enveloped ?? null,
    });
  };
}
