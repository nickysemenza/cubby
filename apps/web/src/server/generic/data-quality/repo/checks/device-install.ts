import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { deviceInstall, device } from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const host = related(
  device,
  (d) => sql`${d.id}=${outer(deviceInstall.deviceId)}`,
);
const load = qualityCheck.records("deviceInstall", deviceInstall, {
  active: host.exists(),
  hardware: host.where((d) => sql`${d.productId} IS NOT NULL`).exists(),
  appVersion: deviceInstall.appVersion,
});
type Install = Awaited<ReturnType<typeof load>>[number];
const DEVICE_INSTALL_QUALITY_RULES_VERSION = 1;
export const deviceInstallChecks = defineStoredEntityChecks({
  entity: "deviceInstall",
  table: deviceInstall,
  rulesVersion: DEVICE_INSTALL_QUALITY_RULES_VERSION,
  load,
  checks: {
    deviceinstall_display_image: qualityCheck.when(
      (r: Install) => r.hardware,
      qualityCheck.hasImage,
    ),
    device_install_device: qualityCheck.observed<Install>((r) => r.active),
    device_install_version: qualityCheck.required<Install>("appVersion"),
  },
});
