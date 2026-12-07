import { z } from "zod";

/** The native platform one physical device runs on. */
export const devicePlatform = z.enum(["ios", "macos"]);

/** Which distribution or build kind an app installation came from. */
export const deviceInstallBundle = z.enum([
  "release",
  "dev",
  "cli",
  "simulator",
  "e2e",
]);
export type DeviceInstallBundle = z.infer<typeof deviceInstallBundle>;

/** Private install credential, bound to the authenticated login and one registration generation. */
export const devicePushRegistration = z.object({
  userId: z.string(),
  sessionId: z.string(),
  token: z.string().regex(/^[a-f0-9]{32,512}$/),
  environment: z.enum(["development", "production"]),
  appIdentity: z.enum(["development", "production"]),
  generation: z.uuid(),
});
export type DevicePushRegistration = z.infer<typeof devicePushRegistration>;

/** @public Register this authenticated install for app alerts. */
export const devicePushRegisterInput = devicePushRegistration
  .pick({ token: true, environment: true, appIdentity: true })
  .extend({ enabled: z.boolean() });
/** @public Registration acknowledgement; never contains a push credential. */
export const devicePushRegisterOutput = z.object({ registered: z.boolean() });
