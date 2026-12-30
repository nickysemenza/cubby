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

/** Lifecycle state of a device install's consolidated delivery Live Activity. */
export const deliveryActivityState = z.enum([
  "idle",
  "starting",
  "active",
  "dismissed",
]);
export type DeliveryActivityState = z.infer<typeof deliveryActivityState>;

/** Register push-to-start, active update token, or user dismissal for the delivery Live Activity. */
export const deliveryLiveActivityRegisterInput = z.strictObject({
  pushToStartToken: apnsPushToken.optional(),
  activityToken: apnsPushToken.nullable().optional(),
  activitySessionId: z.string().min(1).max(128).nullable().optional(),
  dismissedSessionId: z.string().min(1).max(128).optional(),
  environment: apnsEnvironment,
  appIdentity: appleAppIdentity,
});
export type DeliveryLiveActivityRegisterInput = z.infer<
  typeof deliveryLiveActivityRegisterInput
>;

/** Clear delivery Live Activity push credentials for this install (e.g. sign-out). */
export const deliveryLiveActivityClearInput = z.strictObject({
  sessionId: z.string().min(1).max(128).optional(),
});

/** Semantic status tone for one row inside the delivery Live Activity. */
const deliveryActivityStatusTone = z.enum([
  "active",
  "delivered",
  "delayed",
  "muted",
]);
export type DeliveryActivityStatusTone = z.infer<
  typeof deliveryActivityStatusTone
>;

/** One row inside `DeliveryActivityAttributes.ContentState` (mirrors Swift Codable fields). */
const deliveryLiveActivityItem = z.object({
  shipmentShortcode: z.string(),
  title: z.string(),
  trackingSuffix: z.string().nullable().optional(),
  subtitle: z.string().nullable(),
  statusText: z.string().nullable().optional(),
  statusPill: z.string().nullable().optional(),
  statusTone: deliveryActivityStatusTone.nullable().optional(),
  carrierCode: z.string().nullable().optional(),
  delivered: z.boolean(),
  outForDelivery: z.boolean().nullable().optional(),
  delayed: z.boolean().nullable().optional(),
  anonymized: z.boolean().nullable().optional(),
  contents: z.string().nullable().optional(),
  windowStartEpoch: z.number().nullable().optional(),
  windowEndEpoch: z.number().nullable().optional(),
  thumbnailKey: z.string().nullable(),
  isLogoThumbnail: z.boolean().nullable().optional(),
  destination: z.string(),
});
export type DeliveryLiveActivityItem = z.infer<typeof deliveryLiveActivityItem>;

/** Exact JSON `content-state` sent via APNs `liveactivity` pushes (Unix epoch seconds for dates). */
export const deliveryLiveActivityContentState = z.object({
  items: z.array(deliveryLiveActivityItem),
  totalCount: z.int().nonnegative(),
  outForDeliveryCount: z.int().nonnegative().nullable().optional(),
  deliveredCount: z.int().nonnegative().nullable().optional(),
  delayedCount: z.int().nonnegative().nullable().optional(),
  allDelivered: z.boolean(),
  updatedAtEpoch: z.number().nullable().optional(),
});
export type DeliveryLiveActivityContentState = z.infer<
  typeof deliveryLiveActivityContentState
>;

/** An install not seen for this long is inactive and leaves Apple lane counts. */
export const DEVICE_INACTIVE_AFTER_DAYS = 7;
