import type { ActorContext } from "@cubby/schemas/context";
import type { AppleAppIdentity } from "@cubby/schemas/device-fields";
import { runShortcode } from "@cubby/schemas/identifiers";
import type {
  photoRunLiveActivityEndInput,
  photoRunLiveActivityRegisterInput,
  photoRunNotificationEndInput,
  photoRunNotificationRegisterInput,
} from "@cubby/schemas/photo-import-run";
import { and, eq, isNull, sql, type AnyColumn } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { run as runTable, runPushRegistration } from "~/server/db/schema";
import {
  withTokensScrubbed,
  type ApnsEnvironment,
} from "~/server/generic/push/repo/apns";

import { advancePhotoRun } from "./lifecycle";
import type { PushKind } from "./run-push-delivery";

export {
  pushPhotoRunRegistrations,
  type ApnsTransport,
} from "./run-push-delivery";

/**
 * Only the Run's initiating install (`Run.deviceId`, from `X-Cubby-Device`
 * on createRun) may register; executors and other devices never receive this
 * Run's pushes. Re-registering replaces the token (ActivityKit and APNs
 * rotate them) and reopens an ended registration.
 */
async function registerRunPush(
  db: Database,
  actor: ActorContext,
  input: {
    runId: string;
    pushToken: string;
    apnsEnvironment: ApnsEnvironment;
    appIdentity: AppleAppIdentity;
    kind: PushKind;
  },
) {
  const what = input.kind === "alert" ? "notifications" : "a Live Activity";
  // Only the production app has the Live Activity extension and its topic.
  if (input.kind === "live_activity" && input.appIdentity !== "production")
    throw new Error(
      "Live Activities are only supported in the production Cubby app",
    );
  if (!actor.deviceInstallId)
    throw new Error(
      `Registering ${what} needs this install's X-Cubby-Device header`,
    );
  const [run] = await getDb(db)
    .select({ id: runTable.id, deviceId: runTable.deviceId })
    .from(runTable)
    .where(eq(runTable.shortcode, runShortcode.parse(input.runId)))
    .limit(1);
  if (!run) throw new Error(`Run ${input.runId} was not found`);
  if (run.deviceId !== actor.deviceInstallId)
    throw new Error(
      `Run ${input.runId} was started on another install; only that install receives its ${what}`,
    );
  const deviceId = actor.deviceInstallId;
  const now = new Date();
  // Replaying the same token, app build and APNs environment keeps its delivery
  // state, so a re-registration never repeats an alert or Activity update
  // already delivered; a changed registration starts clean.
  const keepIfSameToken = <T extends AnyColumn>(column: T) =>
    sql`CASE WHEN ${runPushRegistration.pushToken} = excluded."pushToken" AND ${runPushRegistration.appIdentity} = excluded."appIdentity" AND ${runPushRegistration.apnsEnvironment} = excluded."apnsEnvironment" THEN ${column} END`;
  await withTokensScrubbed([input.pushToken], () =>
    getDb(db)
      .insert(runPushRegistration)
      .values({
        runId: run.id,
        deviceId,
        kind: input.kind,
        pushToken: input.pushToken,
        apnsEnvironment: input.apnsEnvironment,
        appIdentity: input.appIdentity,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          runPushRegistration.runId,
          runPushRegistration.deviceId,
          runPushRegistration.kind,
        ],
        set: {
          pushToken: input.pushToken,
          apnsEnvironment: input.apnsEnvironment,
          appIdentity: input.appIdentity,
          lastStateKey: keepIfSameToken(runPushRegistration.lastStateKey),
          lastError: keepIfSameToken(runPushRegistration.lastError),
          endedAt: null,
          updatedAt: now,
        },
      }),
  );
  await advancePhotoRun(db, input.runId);
  return { registered: true as const };
}

async function endRunPush(
  db: Database,
  actor: ActorContext,
  input: { runId: string; kind: PushKind },
) {
  if (!actor.deviceInstallId) return { ended: false };
  const [run] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.shortcode, runShortcode.parse(input.runId)))
    .limit(1);
  if (!run) return { ended: false };
  const ended = await getDb(db)
    .update(runPushRegistration)
    .set({ endedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(runPushRegistration.runId, run.id),
        eq(runPushRegistration.deviceId, actor.deviceInstallId),
        eq(runPushRegistration.kind, input.kind),
        isNull(runPushRegistration.endedAt),
      ),
    )
    .returning({ id: runPushRegistration.id });
  return { ended: ended.length > 0 };
}

export const registerPhotoRunLiveActivity = (
  db: Database,
  actor: ActorContext,
  input: z.output<typeof photoRunLiveActivityRegisterInput>,
) => registerRunPush(db, actor, { ...input, kind: "live_activity" });

export const endPhotoRunLiveActivity = (
  db: Database,
  actor: ActorContext,
  input: z.output<typeof photoRunLiveActivityEndInput>,
) => endRunPush(db, actor, { ...input, kind: "live_activity" });

/** Opt-in alerts: a standard APNs device token, independent of any Activity. */
export const registerPhotoRunNotification = (
  db: Database,
  actor: ActorContext,
  input: z.output<typeof photoRunNotificationRegisterInput>,
) =>
  registerRunPush(db, actor, {
    runId: input.runId,
    pushToken: input.deviceToken,
    apnsEnvironment: input.apnsEnvironment,
    appIdentity: input.appIdentity,
    kind: "alert",
  });

export const endPhotoRunNotification = (
  db: Database,
  actor: ActorContext,
  input: z.output<typeof photoRunNotificationEndInput>,
) => endRunPush(db, actor, { ...input, kind: "alert" });
