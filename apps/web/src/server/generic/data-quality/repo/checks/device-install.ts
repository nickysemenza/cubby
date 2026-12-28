import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { deviceInstall, device } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { filled } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const host = related(
  device,
  (d) => sql`${d.id}=${outer(deviceInstall.deviceId)}`,
);
const load = qualityRecords("deviceInstall", deviceInstall, {
  active: host.exists(),
  hardware: host.where((d) => sql`${d.productId} IS NOT NULL`).exists(),
  appVersion: deviceInstall.appVersion,
});
const DEVICE_INSTALL_QUALITY_RULES_VERSION = 1;
export const deviceInstallChecks = defineStoredEntityChecks({
  entity: "deviceInstall",
  table: deviceInstall,
  rulesVersion: DEVICE_INSTALL_QUALITY_RULES_VERSION,
  load,
  facts: { active: "device active" },
  checks: {
    device_install_device: { pass: { active: true } },
    device_install_version: { pass: { appVersion: filled } },
  },
});
