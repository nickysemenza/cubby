import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { ledgerParty, vendor, vendorAccount } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

// The parent keys are required. A historical account can still point at a
// retired vendor or a party that no longer belongs to the household.
const load = qualityRecords("vendorAccount", vendorAccount, {
  activeVendor: related(
    vendor,
    (v) => sql`${v.id}=${outer(vendorAccount.vendorId)}`,
  ).exists(),
  member: related(
    ledgerParty,
    (p) =>
      sql`${p.id}=${outer(vendorAccount.ledgerPartyId)} AND ${p.kind}=${ledgerPartyKind.enum.member}`,
  ).exists(),
});

const VENDOR_ACCOUNT_QUALITY_RULES_VERSION = 1;
export const vendorAccountChecks = defineStoredEntityChecks({
  entity: "vendorAccount",
  table: vendorAccount,
  rulesVersion: VENDOR_ACCOUNT_QUALITY_RULES_VERSION,
  load,
  facts: { activeVendor: "has current vendor", member: "has household member" },
  checks: {
    vendor_account_vendor: { pass: { activeVendor: true } },
    vendor_account_member: { pass: { member: true } },
  },
});
