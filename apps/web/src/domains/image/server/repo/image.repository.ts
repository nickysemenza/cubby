import { imageSchemaBindings } from "~/entity/generated/entity-schema-bindings.image.gen";
import { withMoneyLock } from "~/server/db/money-lock";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { deleteImages, imageScaffold, updateImage } from "./image";

const imageShortcodes = bindShortcodeResolver("image");

/** Images are created by the upload workflow, never as a row CRUD action. */
export const imageRepository = defineRepository("image", {
  schemas: imageSchemaBindings,
  scaffold: imageScaffold,
  update: async (ctx, fields, shortcode, data) =>
    updateImage.read(
      fields,
      ctx.db,
      await imageShortcodes.one(ctx.db, shortcode),
      data,
    ),
  // Image deletion can remove Purchase attachments. Serialize it with
  // Purchase gallery edits before either writer begins taking row locks.
  delete: (ctx, shortcodes) =>
    withMoneyLock(ctx.db, async (db) => {
      const { deletedShortcodes, deletedKeys } = await deleteImages(
        db,
        await imageShortcodes.all(db, shortcodes),
      );
      return { removed: deletedShortcodes, detachedImageKeys: deletedKeys };
    }),
});
