import { locationSchemaBindings } from "~/entity/generated/entity-schema-bindings.location.gen";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { registerLocationImageChange } from "~/server/entity-kernel/repo/mutation-side-effects";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { recordChange } from "~/server/generic/changes/repo/change";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { createLocationRecord, locationScaffold, updateLocation } from "./crud";

const locationShortcodes = bindShortcodeResolver("location");

/**
 * Location image changes enroll vision analysis in the save transaction.
 */
export const locationRepository = defineRepository("location", {
  schemas: locationSchemaBindings,
  scaffold: locationScaffold,
  create: (ctx, fields, data) =>
    withTransactionDatabase(ctx.db, async (db) => {
      const result = await createLocationRecord.read(
        fields,
        db,
        data,
        ctx.actorContext,
      );
      if (data.pendingImageIds?.length)
        await registerLocationImageChange(db, {
          locationId: result.entityId,
          runId: ctx.actorContext.runId ?? undefined,
        });
      return result;
    }),
  update: async (ctx, fields, shortcode, data) => {
    const entityId = await locationShortcodes.one(ctx.db, shortcode);
    const imagesChanged =
      (data.pendingImageIds?.length ?? 0) > 0 ||
      (data.removeImageIds?.length ?? 0) > 0;
    return withTransactionDatabase(ctx.db, async (transactionDb) => {
      const result = await updateLocation.read(
        fields,
        transactionDb,
        entityId,
        data,
        ctx.actorContext,
      );
      if (imagesChanged)
        await registerLocationImageChange(transactionDb, {
          locationId: entityId,
          runId: ctx.actorContext.runId ?? undefined,
        });
      return result;
    });
  },
  afterDelete: (ctx) =>
    recordChange(ctx.db, { kind: "source", categories: ["location"] }),
});
