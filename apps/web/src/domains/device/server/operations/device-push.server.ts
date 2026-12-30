import { devicePushContract } from "~/domains/device/device-push.contract";
import {
  clearDeliveryLiveActivity,
  endDevicePush,
  registerDeliveryLiveActivity,
  registerDevicePush,
  testDevicePush,
} from "~/domains/device/server/repo/device-push";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const devicePushHandlers = implementOperationDomain(devicePushContract, {
  register: (context, input) =>
    registerDevicePush(
      context.db,
      context.actorContext,
      context.auth.sessionId,
      input,
    ),
  end: (context) => endDevicePush(context.db, context.actorContext),
  registerDeliveryActivity: (context, input) =>
    registerDeliveryLiveActivity(
      context.db,
      context.actorContext,
      context.auth.sessionId,
      input,
    ),
  clearDeliveryActivity: (context, input) =>
    clearDeliveryLiveActivity(context.db, context.actorContext, input),
  test: (context, input) => testDevicePush(context.db, input.deviceInstallId),
});
