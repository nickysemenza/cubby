import {
  deviceRegisterInput,
  deviceRegisterOutput,
  deviceSetAllPausedInput,
  deviceSetAllPausedOutput,
} from "@cubby/schemas/device";

import { defineContract, mutation } from "~/contracts/define";

export const deviceContract = defineContract(
  "device",
  {
    register: mutation({
      native: { method: "registerDevice" },
      note: "Register or refresh this app installation and attach it to its Device",
      input: deviceRegisterInput,
      output: deviceRegisterOutput,
      invalidates: ["device"],
    }),
    setAllPaused: mutation({
      native: { method: "setAllDeviceInstallsPaused" },
      note: "Pause or resume background work on every live install of a Device",
      input: deviceSetAllPausedInput,
      output: deviceSetAllPausedOutput,
      invalidates: ["device"],
      command: { label: "Pause or resume all installs", confirmation: null },
    }),
  },
  { exposure: "view" },
);
