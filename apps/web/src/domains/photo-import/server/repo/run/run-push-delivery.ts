import type { AppleAppIdentity } from "@cubby/schemas/device-fields";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  photoRunLiveActivityContentState,
  type PhotoRunLifecycle,
  type PhotoRunLiveActivityContentState,
} from "@cubby/schemas/photo-import-run";
import { APPLE_APP_IDENTITIES } from "@cubby/schemas/values/apple-app-identity";
import { and, eq, isNull } from "drizzle-orm";

import { getApnsCredentials } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { runPushRegistration } from "~/server/db/schema";
import {
  apnsJwt,
  fetchApns,
  withTokensScrubbed,
  redactPushToken,
  DEAD_TOKEN_REASONS,
  type ApnsOutcome,
  type ApnsEnvironment,
  type ApnsCredentials,
  type ApnsTransport,
} from "~/server/generic/push/repo/apns";

export type { ApnsTransport } from "~/server/generic/push/repo/apns";

/** A build's standard alerts use its bundle id as the APNs topic. */
const apnsAlertTopic = (identity: AppleAppIdentity) =>
  APPLE_APP_IDENTITIES[identity].bundleIdentifier;
/** Live Activities exist only in the production app (iOS). */
const APNS_LIVE_ACTIVITY_TOPIC = `${APPLE_APP_IDENTITIES.production.bundleIdentifier}.push-type.liveactivity`;

export type PushKind = (typeof runPushRegistration.$inferSelect)["kind"];

/** What the Activity shows for a lifecycle; keys match the Swift ContentState. */
function photoRunActivityContent(
  lifecycle: PhotoRunLifecycle,
): PhotoRunLiveActivityContentState {
  const planned = lifecycle.plannedImageCount ?? lifecycle.finalizedImageCount;
  const describeTotal = Math.max(
    lifecycle.describedImageCount + lifecycle.failedImageIds.length,
    lifecycle.finalizedImageCount - lifecycle.skippedImageCount,
  );
  const base = { needsAttention: false };
  switch (lifecycle.phase) {
    case "waiting_for_upload":
      return {
        ...base,
        phase: "waiting_for_upload",
        title: "Uploading photos",
        detail: `${lifecycle.finalizedImageCount} of ${planned} uploaded`,
        completed: lifecycle.finalizedImageCount,
        total: planned,
      };
    case "describing":
      return {
        ...base,
        phase: "describing",
        title: "Describing photos",
        detail: `${lifecycle.describedImageCount} of ${describeTotal} described`,
        completed: lifecycle.describedImageCount,
        total: describeTotal,
      };
    case "needs_attention":
      return {
        phase: "needs_attention",
        title: "Photo import needs attention",
        detail: lifecycle.failedImageIds.length
          ? `${lifecycle.failedImageIds.length} photo descriptions failed`
          : (lifecycle.dispatchError ??
            "Grouping stopped before every photo was resolved; open the Run"),
        completed: lifecycle.describedImageCount,
        total: describeTotal,
        needsAttention: true,
      };
    case "grouping":
      return {
        ...base,
        phase: "grouping",
        title: "Grouping photos",
        detail: `Cubby is grouping ${lifecycle.describedImageCount} photos`,
        completed: lifecycle.describedImageCount,
        total: describeTotal,
      };
    case "ready_for_handoff":
      return {
        ...base,
        phase: "ready_for_handoff",
        title: "Ready for Claude or Codex",
        detail: "Copy the handoff prompt to group these photos",
        completed: lifecycle.describedImageCount,
        total: describeTotal,
      };
    case "ready_for_review":
      return {
        ...base,
        phase: "ready_for_review",
        title: "Ready to review",
        detail: `${lifecycle.proposedGroupCount} groups to approve`,
        completed: lifecycle.committedGroupCount,
        total: lifecycle.committedGroupCount + lifecycle.proposedGroupCount,
      };
    case "completed":
      return {
        ...base,
        phase: "completed",
        title: "Photo import complete",
        detail: `${lifecycle.committedGroupCount} groups approved`,
        completed: lifecycle.committedGroupCount,
        total: lifecycle.committedGroupCount,
      };
  }
}

const ALERT_PHASES = new Set([
  "needs_attention",
  "ready_for_review",
  "ready_for_handoff",
]);
const ENDING_PHASES = new Set([
  "ready_for_review",
  "ready_for_handoff",
  "completed",
]);

/**
 * Push the Run's current state to each open registration: a Live Activity
 * update whose content differs, or one alert per entry into an alerting
 * phase. Never throws: a missing credential or APNs refusal is kept verbatim
 * (token scrubbed) in `lastError` and retried on the next change or sweep.
 */
export async function pushPhotoRunRegistrations(
  db: Database,
  runId: RunId,
  publicId: string,
  lifecycle: PhotoRunLifecycle,
  transport: ApnsTransport = fetchApns,
  credentials: ApnsCredentials | undefined = getApnsCredentials(),
) {
  const rows = await getDb(db)
    .select({
      id: runPushRegistration.id,
      kind: runPushRegistration.kind,
      pushToken: runPushRegistration.pushToken,
      apnsEnvironment: runPushRegistration.apnsEnvironment,
      appIdentity: runPushRegistration.appIdentity,
      lastStateKey: runPushRegistration.lastStateKey,
    })
    .from(runPushRegistration)
    .where(
      and(
        eq(runPushRegistration.runId, runId),
        isNull(runPushRegistration.endedAt),
      ),
    );
  if (!rows.length) return { sent: 0 };
  return withTokensScrubbed(
    rows.map((row) => row.pushToken),
    () =>
      deliverPhotoRunPushes(
        db,
        rows,
        publicId,
        lifecycle,
        transport,
        credentials,
      ),
  );
}

async function deliverPhotoRunPushes(
  db: Database,
  rows: readonly {
    id: string;
    kind: PushKind;
    pushToken: string;
    apnsEnvironment: ApnsEnvironment;
    appIdentity: AppleAppIdentity;
    lastStateKey: string | null;
  }[],
  publicId: string,
  lifecycle: PhotoRunLifecycle,
  transport: ApnsTransport,
  credentials: ApnsCredentials | undefined,
) {
  const content = photoRunLiveActivityContentState.parse(
    photoRunActivityContent(lifecycle),
  );
  const stateKey = JSON.stringify(content);
  const ending = ENDING_PHASES.has(content.phase);
  let sent = 0;
  for (const row of rows) {
    const now = new Date();
    const sameToken = and(
      eq(runPushRegistration.id, row.id),
      eq(runPushRegistration.pushToken, row.pushToken),
      eq(runPushRegistration.appIdentity, row.appIdentity),
      eq(runPushRegistration.apnsEnvironment, row.apnsEnvironment),
    );
    const key =
      row.kind === "alert"
        ? JSON.stringify([
            lifecycle.phase,
            lifecycle.plannedImageCount ?? lifecycle.finalizedImageCount,
          ])
        : stateKey;
    if (row.lastStateKey === key) continue;
    const observed = and(
      sameToken,
      row.lastStateKey === null
        ? isNull(runPushRegistration.lastStateKey)
        : eq(runPushRegistration.lastStateKey, row.lastStateKey),
    );
    const claimed = and(sameToken, eq(runPushRegistration.lastStateKey, key));
    if (row.kind === "alert" && !ALERT_PHASES.has(lifecycle.phase)) {
      await getDb(db)
        .update(runPushRegistration)
        .set({ lastStateKey: key, updatedAt: now })
        .where(observed);
      continue;
    }
    if (!credentials) {
      await getDb(db)
        .update(runPushRegistration)
        .set({
          lastError:
            "APNs credentials are not configured (APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY)",
          updatedAt: now,
        })
        .where(sameToken);
      continue;
    }
    const [claim] = await getDb(db)
      .update(runPushRegistration)
      .set({ lastStateKey: key, updatedAt: now })
      .where(observed)
      .returning({ id: runPushRegistration.id });
    if (!claim) continue;
    const timestamp = Math.floor(now.getTime() / 1000);
    const request =
      row.kind === "alert"
        ? {
            pushType: "alert",
            topic: apnsAlertTopic(row.appIdentity),
            priority: "10",
            body: {
              aps: {
                alert: { title: content.title, body: content.detail },
                sound: "default",
                "thread-id": publicId,
              },
              runId: publicId,
            },
          }
        : {
            pushType: "liveactivity",
            topic: APNS_LIVE_ACTIVITY_TOPIC,
            priority: ALERT_PHASES.has(content.phase) || ending ? "10" : "5",
            body: {
              aps: {
                timestamp,
                event: ending ? "end" : "update",
                "content-state": content,
                "stale-date": timestamp + 60 * 60,
                ...(ending ? { "dismissal-date": timestamp + 15 * 60 } : {}),
                ...(ALERT_PHASES.has(content.phase)
                  ? { alert: { title: content.title, body: content.detail } }
                  : {}),
              },
            },
          };
    let outcome: ApnsOutcome;
    try {
      outcome = await transport({
        environment: row.apnsEnvironment,
        pushToken: row.pushToken,
        headers: {
          authorization: `bearer ${await apnsJwt(credentials, timestamp)}`,
          "apns-push-type": request.pushType,
          "apns-topic": request.topic,
          "apns-priority": request.priority,
        },
        body: JSON.stringify(request.body),
      });
    } catch (error) {
      outcome = { status: 0, reason: String(error) };
    }
    const delivered = outcome.status === 200;
    const dead =
      outcome.status === 410 ||
      (outcome.reason !== null && DEAD_TOKEN_REASONS.has(outcome.reason));
    await getDb(db)
      .update(runPushRegistration)
      .set({
        lastStateKey: delivered ? key : row.lastStateKey,
        lastSentAt: delivered ? now : undefined,
        lastError: delivered
          ? null
          : redactPushToken(
              `APNs ${outcome.status}: ${outcome.reason ?? "no reason"}`,
              row.pushToken,
            ),
        endedAt:
          (delivered && ending && row.kind === "live_activity") || dead
            ? now
            : undefined,
        updatedAt: now,
      })
      .where(claimed);
    if (delivered) sent += 1;
  }
  return { sent };
}
