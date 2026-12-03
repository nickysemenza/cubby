import { vendorOut } from "@cubby/schemas/entities/vendor";
import type { fetchVendorLogoInput } from "@cubby/schemas/vendor";
import { mergeVendorsOut } from "@cubby/schemas/vendor";

import { vendorContract } from "~/contracts/vendor.contract";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { setSenderAttribution } from "~/server/domains/purchase-import/repo/sender-attribution";
import {
  createVendor,
  decideVendorIdentity,
  previewVendorMerge,
} from "~/server/domains/vendor/repo/vendor";
import { fetchAndAttachVendorLogo } from "~/server/domains/vendor/service/vendor-logo.service";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";
import { workflow } from "~/server/workflows/runtime/builder";
import { bindWorkflow } from "~/server/workflows/runtime/operation";

/** The logo writer registers its change inside the attachment transaction. */
const fetchVendorLogoWorkflow = bindWorkflow(
  workflow<EntityKernelContext, typeof fetchVendorLogoInput._output>(
    "vendor.fetchLogo",
  )
    .commit("fetch", async ({ context }, { input }) =>
      fetchAndAttachVendorLogo(context.db, input.id, context.actorContext),
    )
    .call(
      "enveloped",
      async ({ context }, { fetch }) =>
        (
          await publicFieldEnvelopeRows({
            db: context.db,
            entity: "vendor",
            schema: vendorOut,
            rows: [fetch.output],
          })
        )[0],
    )
    .output(({ enveloped }) => {
      if (!enveloped) throw new Error("Vendor logo read returned no record");
      return enveloped;
    }),
);

export const vendorHandlers = implementOperationDomain(vendorContract, {
  setSender: async (context, input) => {
    await withTransactionDatabase(context.db, async (db) => {
      await setSenderAttribution(db, input, context.actorContext);
      await publishBackgroundTasks(
        db,
        [
          {
            kind: "maintenance.purchase-discovery",
            requestedAt: new Date().toISOString(),
          },
        ],
        { source: "sender-attribution" },
      );
    });
    return { sender: input.sender, vendorId: input.vendorId };
  },
  keepSeparate: async (context, input) => {
    await decideVendorIdentity(context.db, input.vendors, context.actorContext);
    return { recorded: true as const };
  },
  createDistinct: (context, input) =>
    withTransactionDatabase(context.db, async (db) => {
      const { output } = await createVendor(
        db,
        { ...input.vendor, distinctFrom: input.distinctFrom },
        context.actorContext,
      );
      await decideVendorIdentity(
        db,
        [output.id, ...input.distinctFrom],
        context.actorContext,
        "distinct",
        true,
      );
      return { id: output.id };
    }),
  confirmSame: async (context, input) => {
    await decideVendorIdentity(
      context.db,
      input.vendors,
      context.actorContext,
      "same",
    );
    return { recorded: true as const };
  },
  merge: async (context, input) => {
    const merge = await executeEntityAs(context, "merge", {
      entity: "vendor",
      data: input,
    });
    return mergeVendorsOut.parse({
      vendor: merge.item,
      mergeSummary: merge.mergeSummary,
    });
  },
  previewMerge: async (context, input) => {
    const preview = await previewVendorMerge(context.db, input);
    return {
      orderChoices: preview.orderChoices,
      blockedFolds: preview.folds.flatMap((fold) =>
        fold.rule === "c" ? [fold.absorbed.purchaseId] : [],
      ),
    };
  },
  fetchLogo: (context, input) => fetchVendorLogoWorkflow(context, input),
});
