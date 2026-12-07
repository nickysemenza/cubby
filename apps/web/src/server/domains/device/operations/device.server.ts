import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import { deviceContract } from "~/contracts/device.contract";
import { setAllDeviceInstallsPaused } from "~/server/domains/device/repo/device";
import { registerDeviceInstall } from "~/server/domains/device/repo/device-participation";
import { invalidateCompanionDevicesAfterCommit } from "~/server/domains/image-processing/repo/companion-doorbell";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const deviceHandlers = implementOperationDomain(deviceContract, {
  register: async (context, input) => {
    const owner = await currentMemberLedgerParty(
      context.db,
      context.actorContext,
    );
    const result = await registerDeviceInstall(context.db, {
      ...input,
      ledgerPartyId: owner?.id ?? null,
    });
    if (result.deviceCreated) {
      await logAuditEntry(context.db, context.actorContext, {
        entityKind: "device",
        entityId: result.deviceId,
        action: "create",
      });
    }
    if (result.installCreated) {
      await logAuditEntry(context.db, context.actorContext, {
        entityKind: "deviceInstall",
        entityId: result.deviceInstallId,
        action: "create",
      });
    }
    if (
      result.deviceCreated ||
      result.installCreated ||
      result.installUpdated ||
      result.machineKeyAdded
    ) {
      await invalidateCompanionDevicesAfterCommit(context.db);
    }
    return {
      deviceId: parseShortcodeFor("device", result.deviceShortcode),
      deviceInstallId: parseShortcodeFor(
        "deviceInstall",
        result.deviceInstallShortcode,
      ),
      deviceName: result.deviceName,
      automaticWork: result.automaticWork,
      remotePaused: result.remotePaused,
    };
  },
  setAllPaused: (context, input) =>
    setAllDeviceInstallsPaused(context.db, input, context.actorContext),
});
