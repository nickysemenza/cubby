import { vendorOut } from "@cubby/schemas/entities/vendor";
import type { fetchVendorLogoInput } from "@cubby/schemas/vendor";
import { mergeVendorsOut } from "@cubby/schemas/vendor";

import { setSenderAttribution } from "~/domains/purchase-import/server/repo/sender-attribution";
import {
  createVendor,
  decideVendorIdentity,
  previewVendorMerge,
} from "~/domains/vendor/server/repo/vendor";
import { fetchAndAttachVendorLogo } from "~/domains/vendor/server/service/vendor-logo.service";
import { vendorContract } from "~/domains/vendor/vendor.contract";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";

/** The logo writer registers its change inside the attachment transaction. */
async function fetchVendorLogoWorkflow(
  context: EntityKernelContext,
  input: typeof fetchVendorLogoInput._output,
) {
  const fetched = await fetchAndAttachVendorLogo(
    context.db,
    input.id,
    context.actorContext,
  );
  const [enveloped] = await publicFieldEnvelopeRows({
    db: context.db,
    entity: "vendor",
    schema: vendorOut,
    rows: [fetched.output],
  });
  if (!enveloped) throw new Error("Vendor logo read returned no record");
  return enveloped;
}

export const vendorHandlers = implementOperationDomain(vendorContract, {
  setSender: async (context, input) => {
    const receipt = await withTransactionDatabase(context.db, async (db) => {
      const saved = await setSenderAttribution(db, input, context.actorContext);
      await publishBackgroundTasks(db, [
        {
          kind: "maintenance.purchase-discovery",
          wake: "repair",
          requestedAt: new Date().toISOString(),
        },
      ]);
      return saved;
    });
    return {
      sender: input.sender,
      vendorId: input.vendorId,
      operationId: receipt.operationId,
      auditEntryKeys: receipt.entries.map((entry) => entry.auditEntryKey),
    };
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
  fetchLogo: fetchVendorLogoWorkflow,
});
