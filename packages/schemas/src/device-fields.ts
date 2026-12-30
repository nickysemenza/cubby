import { APPLE_APP_IDENTITIES } from "@cubby/schemas/values/apple-app-identity";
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

/** Lowercase hex APNs device or Live Activity push token. */
export const apnsPushToken = z.string().regex(/^[0-9a-f]{16,512}$/u);

/** APNs delivery gateway for a registered push token. */
export const apnsEnvironment = z.enum(["development", "production"]);
export type ApnsEnvironment = z.infer<typeof apnsEnvironment>;

/**
 * Which Cubby app build registered a push token, keyed like
 * `APPLE_APP_IDENTITIES`: it names the APNs topic (the build's bundle id), so
 * a token is never addressed to another build's topic.
 */
export const appleAppIdentity = z.keyof(
  z.object(
    // SAFETY: one entry per APPLE_APP_IDENTITIES key, built from its own keys.
    Object.fromEntries(
      Object.keys(APPLE_APP_IDENTITIES).map((key) => [key, z.unknown()]),
    ) as Record<keyof typeof APPLE_APP_IDENTITIES, z.ZodUnknown>,
  ),
);
export type AppleAppIdentity = z.infer<typeof appleAppIdentity>;

/** Private install credential, bound to the authenticated login and one registration generation. */
export const devicePushRegistration = z.object({
  userId: z.string(),
  sessionId: z.string(),
  token: apnsPushToken,
  environment: apnsEnvironment,
  appIdentity: appleAppIdentity,
  generation: z.uuid(),
});

/** Register this authenticated install for app alerts. */
export const devicePushRegisterInput = devicePushRegistration
  .pick({ token: true, environment: true, appIdentity: true })
  .extend({ enabled: z.boolean() });
/** Registration acknowledgement; never contains a push credential. */
export const devicePushRegisterOutput = z.object({ registered: z.boolean() });

/** An install not seen for this long is inactive and leaves Apple lane counts. */
export const DEVICE_INACTIVE_AFTER_DAYS = 7;
