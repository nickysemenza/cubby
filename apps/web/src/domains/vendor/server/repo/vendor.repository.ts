import { vendorRawOut as rawVendorOut } from "@cubby/schemas/entity-contracts/vendor";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  mergeVendorsInput,
  vendorMergeSummaryOut,
} from "@cubby/schemas/vendor";
import { z } from "zod";

import { vendorSchemaBindings } from "~/entity/generated/entity-schema-bindings.vendor.gen";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  createVendor,
  deleteVendors,
  mergeVendors,
  previewVendorMerge,
  updateVendor,
  vendorScaffold,
} from "./vendor";

export const vendorRepository = defineRepository("vendor", {
  schemas: vendorSchemaBindings,
  scaffold: vendorScaffold,
  create: asActor(createVendor.read),
  update: asActor(updateVendor.read),
  delete: (ctx, ids) => deleteVendors(ctx.db, ids, ctx.actorContext),
  merge: {
    input: mergeVendorsInput,
    output: z.object({
      vendor: rawVendorOut,
      mergeSummary: vendorMergeSummaryOut,
    }),
    item: (output) => output.vendor,
    blockers: async (ctx, input) =>
      (await previewVendorMerge(ctx.db, input)).blockers,
    summary: (output) => output.mergeSummary,
    execute: async (ctx, input) => {
      const { vendor, mergeSummary } = await mergeVendors(
        ctx.db,
        input,
        ctx.actorContext,
      );
      const entityId = await resolveLiveShortcode(ctx.db, vendor.id, "vendor");
      return {
        output: { vendor, mergeSummary },
        entityId: entityId ? parseEntityId("vendor", entityId) : null,
      };
    },
  },
});
