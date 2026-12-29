import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import { deviceContract } from "~/domains/device/device.contract";
import { setAllDeviceInstallsPaused } from "~/domains/device/server/repo/device";
import { registerDeviceInstall } from "~/domains/device/server/repo/device-participation";
import { invalidateCompanionDevicesAfterCommit } from "~/domains/image-processing/server/repo/companion-doorbell";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const deviceHandlers = implementOperationDomain(deviceContract, {
  register: async (context, input) => {
    const owner = await currentMemberLedgerParty(
      context.db,
      context.actorContext,
    );
    const result = await withTransactionDatabase(context.db, async (tx) => {
      const registered = await registerDeviceInstall(tx, {
        ...input,
        ledgerPartyId: owner?.id ?? null,
      });
      if (registered.deviceCreated) {
        await logAuditEntry(tx, context.actorContext, {
          entityKind: "device",
          entityId: registered.deviceId,
          action: "create",
        });
      }
      if (registered.installCreated) {
        await logAuditEntry(tx, context.actorContext, {
          entityKind: "deviceInstall",
          entityId: registered.deviceInstallId,
          action: "create",
        });
      }
      if (
        registered.deviceCreated ||
        registered.installCreated ||
        registered.installUpdated ||
        registered.machineKeyAdded
      ) {
        await invalidateCompanionDevicesAfterCommit(tx);
      }
      return registered;
    });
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
