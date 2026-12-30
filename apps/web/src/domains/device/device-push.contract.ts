import {
  deliveryLiveActivityClearInput,
  deliveryLiveActivityRegisterInput,
  devicePushRegisterInput,
  devicePushRegisterOutput,
} from "@cubby/schemas/device-fields";
import { deviceInstallShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { defineContract, mutation } from "~/contracts/define";

export const devicePushContract = defineContract(
  "devicePush",
  {
    register: mutation({
      native: { method: "registerDevicePush" },
      note: "Native push token registration for the signed-in install",
      input: devicePushRegisterInput,
      output: devicePushRegisterOutput,
    }),
    end: mutation({
      native: { method: "endDevicePush" },
      note: "Native push token teardown for the signed-in install",
      input: z.null(),
      output: devicePushRegisterOutput,
    }),
    registerDeliveryActivity: mutation({
      native: { method: "registerDeliveryLiveActivity" },
      note: "Register push-to-start, active ActivityKit push token, or user dismissal for delivery Live Activities",
      input: deliveryLiveActivityRegisterInput,
      output: devicePushRegisterOutput,
    }),
    clearDeliveryActivity: mutation({
      native: { method: "clearDeliveryLiveActivity" },
      note: "Clear delivery Live Activity push tokens for the signed-in install (sign-out or Activity end)",
      input: deliveryLiveActivityClearInput.nullable(),
      output: devicePushRegisterOutput,
    }),
    test: mutation({
      note: "Settings button that pushes to a specific app install; agents have no device",
      input: z.object({ deviceInstallId: deviceInstallShortcode }),
      output: z.object({ accepted: z.boolean(), error: z.string().nullable() }),
      command: { label: "Send test notification", confirmation: null },
    }),
  },
  { exposure: "view" },
);
