import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { resolveCarrierName } from "./carrier-evidence";
import { carrierReference } from "./evidence-intake";

describe("carrier alias resolution on import", () => {
  const ctx = withTestDb();

  it("resolves importer spellings and service labels to the canonical carrier", async () => {
    const fedex = await createRepoIdentity(ctx, "vendor", { name: "FedEx" });
    const freight = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Freight Partner",
      aliases: ["FedEx Freight"],
    });
    await createRepoIdentity(ctx, "vendor", { name: "FedEx Office" });

    for (const spelling of [
      "FEDEX CORPORATION",
      "FEDEX SMARTPOST",
      "FedEx Ground Economy",
      "FDXGND",
      "FedX ground",
    ])
      expect((await resolveCarrierName(ctx.db, spelling))?.shortcode).toBe(
        fedex.output.id,
      );
    // An exact name or alias still owns identity ahead of the family.
    expect((await resolveCarrierName(ctx.db, "FedEx Freight"))?.shortcode).toBe(
      freight.output.id,
    );
    expect(await resolveCarrierName(ctx.db, "Synthetic Courier")).toBeNull();
    // A family with no canonical Vendor still creates nothing.
    expect(await resolveCarrierName(ctx.db, "UPS SurePost")).toBeNull();

    // An explicit carrier with its own service label is not a disagreement.
    const code = parseShortcodeFor("vendor", fedex.output.id);
    expect((await carrierReference(ctx.db, code, "FEDEX SMARTPOST")).code).toBe(
      code,
    );
    await expect(
      carrierReference(ctx.db, code, "United Parcel Service"),
    ).rejects.toThrow(/Carrier reference and literal carrier name disagree/);
  });
});
