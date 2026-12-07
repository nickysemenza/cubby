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
      note: "Register or refresh this app installation and attach it to its Device",
      input: deviceRegisterInput,
      output: deviceRegisterOutput,
      invalidates: ["device"],
    }),
    setAllPaused: mutation({
      note: "Pause or resume background work on every live install of a Device",
      input: deviceSetAllPausedInput,
      output: deviceSetAllPausedOutput,
      invalidates: ["device"],
      command: { label: "Pause or resume all installs", confirmation: null },
    }),
  },
  { exposure: "view" },
);
