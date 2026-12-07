import { z } from "zod";
import { deviceInstallBundle, devicePlatform } from "./device-fields";
import { deviceInstallShortcode, deviceShortcode } from "./identifiers";

/** @public Register or refresh this app installation and attach it to its Device. */
export const deviceRegisterInput = z.object({
  installationId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  platform: devicePlatform,
  machineKey: z.string().trim().min(1).max(200).nullable().optional(),
  bundle: deviceInstallBundle.nullable().optional(),
  appVersion: z.string().trim().min(1).max(100).nullable().optional(),
  osVersion: z.string().trim().min(1).max(100).nullable().optional(),
  automaticWork: z.boolean().optional(),
  appleIntelligenceAvailable: z.boolean().nullable().optional(),
});
export type DeviceRegisterInput = z.infer<typeof deviceRegisterInput>;

/** @public The Device and DeviceInstall identities produced by `device.register`. */
export const deviceRegisterOutput = z.object({
  deviceId: deviceShortcode,
  deviceInstallId: deviceInstallShortcode,
  deviceName: z.string().min(1),
  automaticWork: z.boolean(),
  remotePaused: z.boolean(),
});
export type DeviceRegisterOutput = z.infer<typeof deviceRegisterOutput>;

/** @public Pause or resume background work on every live install of a Device. */
export const deviceSetAllPausedInput = z.object({
  deviceId: deviceShortcode,
  remotePaused: z.boolean(),
});
export type DeviceSetAllPausedInput = z.infer<typeof deviceSetAllPausedInput>;

/** @public Summary of how many live installs had their paused state updated. */
export const deviceSetAllPausedOutput = z.object({
  deviceId: deviceShortcode,
  remotePaused: z.boolean(),
  updatedCount: z.number().int().nonnegative(),
});
export type DeviceSetAllPausedOutput = z.infer<typeof deviceSetAllPausedOutput>;
