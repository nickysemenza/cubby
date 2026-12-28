import { device } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { filled } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadDeviceQualityRecords = qualityRecords("device", device, {
  ledgerPartyId: device.ledgerPartyId,
});

/** Bump when the rules or their declared scoring metadata change. */
const DEVICE_QUALITY_RULES_VERSION = 1;

export const deviceChecks = defineStoredEntityChecks({
  entity: "device",
  table: device,
  rulesVersion: DEVICE_QUALITY_RULES_VERSION,
  load: loadDeviceQualityRecords,
  facts: { ledgerPartyId: "owner" },
  checks: {
    // Check-in recency is operational state, not a completeness fact.
    device_owner_missing: { pass: { ledgerPartyId: filled } },
  },
});
