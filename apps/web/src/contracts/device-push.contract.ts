import {
  devicePushRegisterInput,
  devicePushRegisterOutput,
} from "@cubby/schemas/device-fields";
import { deviceShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { defineContract, mutation } from "~/contracts/define";

export const devicePushContract = defineContract(
  "devicePush",
  {
    register: mutation({
      note: "Native push token registration for the signed-in device",
      input: devicePushRegisterInput,
      output: devicePushRegisterOutput,
    }),
    end: mutation({
      note: "Native push token teardown for the signed-in device",
      input: z.null(),
      output: devicePushRegisterOutput,
    }),
    test: mutation({
      note: "Settings button that pushes to the caller's own device; agents have no device",
      input: z.object({ deviceId: deviceShortcode }),
      output: z.object({ accepted: z.boolean(), error: z.string().nullable() }),
      command: { label: "Send test notification", confirmation: null },
    }),
  },
  { exposure: "view" },
);
