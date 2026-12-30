import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, type PlantingId } from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray } from "drizzle-orm";

import { gardenEntrySchemaBindings } from "~/entity/generated/entity-schema-bindings.gardenEntry.gen";
import { plantingSchemaBindings } from "~/entity/generated/entity-schema-bindings.planting.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityLink, planting } from "~/server/db/schema";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { DECLARED_EDGE_DELETE_HOOKS } from "~/server/generated/declared-edges.gen";
import {
  diffUnorderedIdSet,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  createGardenEntry,
  createPlanting,
  gardenEntryScaffold,
  plantingScaffold,
  updateGardenEntry,
  updatePlanting,
} from "./garden";

const plantings = bindShortcodeResolver("planting");
const entries = bindShortcodeResolver("gardenEntry");

/** Live (entry, planting code) pairs of every entry naming one of `ids`. */
const entryPlantingSets = async (
  db: Database | DrizzleTransaction,
  ids: readonly PlantingId[],
) => {
  const touched = unwrapDb(db)
    .select({ id: entityLink.fromEntityId })
    .from(entityLink)
    .where(
      and(
        inArray(entityLink.toEntityId, [...ids]),
        liveLinks("gardenEntryPlanting"),
      ),
    );
  return unwrapDb(db)
    .select({
      gardenEntryId: entityLink.fromEntityId,
      plantingId: entityLink.toEntityId,
      shortcode: planting.shortcode,
    })
    .from(entityLink)
    .innerJoin(planting, eq(planting.id, entityLink.toEntityId))
    .where(
      and(
        inArray(entityLink.fromEntityId, touched),
        liveLinks("gardenEntryPlanting"),
        notDeleted(planting),
      ),
    )
    .orderBy(asc(entityLink.fromEntityId), asc(planting.shortcode));
};

/** Each affected entry's `plantingIds` set loses the deleted plantings. */
const auditEntryPlantingSets = async (
  tx: DrizzleTransaction,
  ids: readonly PlantingId[],
  actor: ActorContext,
) => {
  const removed = new Set<string>(ids);
  const byEntry = new Map<string, { before: string[]; after: string[] }>();
  for (const row of await entryPlantingSets(tx, ids)) {
    const sets = byEntry.get(row.gardenEntryId) ?? { before: [], after: [] };
    const code = parseShortcodeFor("planting", row.shortcode);
    sets.before.push(code);
    if (!removed.has(row.plantingId)) sets.after.push(code);
    byEntry.set(row.gardenEntryId, sets);
  }
  await logAuditEntries(
    tx,
    actor,
    [...byEntry].flatMap(([gardenEntryId, { before, after }]) => {
      const changes = diffUnorderedIdSet(before, after);
      return changes
        ? [
            {
              entityKind: "gardenEntry" as const,
              entityId: gardenEntryId,
              action: "update" as const,
              changes: { plantingIds: changes },
            },
          ]
        : [];
    }),
  );
};

export const plantingRepository = defineRepository("planting", {
  schemas: plantingSchemaBindings,
  scaffold: plantingScaffold,
  create: asActor(createPlanting.read),
  update: async (ctx, fields, shortcode, data) =>
    updatePlanting.read(
      fields,
      ctx.db,
      await plantings.one(ctx.db, shortcode),
      data,
      ctx.actorContext,
    ),
  delete: async (ctx, shortcodes) => {
    const ids = await plantings.all(ctx.db, shortcodes);
    const result = await deleteByPolicy(ctx.db, {
      entity: "planting",
      ids,
      actor: ctx.actorContext,
      factoryHooks: await DECLARED_EDGE_DELETE_HOOKS.planting({
        actor: ctx.actorContext,
      }),
    });
    await recordChange(ctx.db, { kind: "source", categories: ["gardenEntry"] });
    return result;
  },
});

export const gardenEntryRepository = defineRepository("gardenEntry", {
  schemas: gardenEntrySchemaBindings,
  scaffold: gardenEntryScaffold,
  create: asActor(createGardenEntry.read),
  update: async (ctx, fields, shortcode, data) =>
    updateGardenEntry.read(
      fields,
      ctx.db,
      await entries.one(ctx.db, shortcode),
      data,
      ctx.actorContext,
    ),
});

export const plantingDeleteEdgeHandlers = (context: {
  actor: ActorContext;
}) => ({
  auditMemberships: (tx: DrizzleTransaction, ids: PlantingId[]) =>
    auditEntryPlantingSets(tx, ids, context.actor),
});
