import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { parseEntityRef } from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import type { Database } from "~/server/db";
import {
  type EntityKernelContext,
  entityKernelContextSchema,
} from "~/server/entity-kernel/adapter";
import {
  entityBrowserMutationCommandSchema,
  entityBulkUpdateCommandSchema,
  type EntityKernelEntity,
  type EntityBrowserMutationCommand,
} from "~/server/entity-kernel/contracts";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import {
  lookupShortcodes,
  resolveAllOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { createTestRequestContext } from "./request-context";

/** The kernel context every repository method takes, acting as `actor`. */
export const createTestKernelContext = (
  db: Database,
  actor: ActorContext,
): EntityKernelContext =>
  entityKernelContextSchema.parse({
    ...createTestRequestContext(db, { auth: { userId: actor.userId } }),
    actorContext: actor,
  });

/** Repository fixtures carry private ids; exercise bulk behavior at its public
 * shortcode seam while preserving deterministic audit/storage read-back. */
export const bulkUpdateFor =
  <E extends EntityKernelEntity>(entity: E) =>
  async (
    db: Database,
    ids: readonly string[],
    data: unknown,
    actor: ActorContext,
  ) => {
    const code = async (id: string) => {
      if (parseShortcode(id)) return id;
      const ref = parseEntityRef<ShortcodeEntity>(entity, id);
      const found = (await lookupShortcodes(db, [ref])).get(
        entityRefKey(entity, ref.id),
      );
      if (!found) throw new Error(`Synthetic fixture ${entity} was not found`);
      return found;
    };
    const publicIds = await Promise.all(ids.map(code));
    const result = await executeEntityAs(
      createTestKernelContext(db, actor),
      "bulkUpdate",
      entityBulkUpdateCommandSchema.parse({
        action: "bulkUpdate",
        entity,
        ids: publicIds,
        data,
      }),
    );
    const updatedShortcodes = result.updatedReferences.map((ref) => ref.id);
    return {
      updatedShortcodes,
      updatedIds: await resolveAllOrThrow(db, entity, updatedShortcodes),
    };
  };

/** Delete through the kernel: the declared policy inside its transaction. */
export const deleteThroughKernel = (
  db: Database,
  actor: ActorContext,
  entity: EntityKernelEntity,
  ids: readonly string[],
) =>
  executeEntity(createTestKernelContext(db, actor), {
    action: "delete",
    entity,
    ids: [...ids],
  });

/** Update through the kernel: the repository's update with its validation. */
export const updateThroughKernel = (
  db: Database,
  actor: ActorContext,
  entity: EntityKernelEntity,
  id: string,
  data: Extract<EntityBrowserMutationCommand, { action: "update" }>["data"],
) =>
  executeEntity(
    createTestKernelContext(db, actor),
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity,
      id,
      data,
    }),
  );
