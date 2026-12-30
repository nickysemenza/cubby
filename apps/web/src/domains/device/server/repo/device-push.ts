import type { ActorContext } from "@cubby/schemas/context";
import {
  deliveryLiveActivityRegisterInput,
  devicePushRegistration,
  type DeliveryLiveActivityRegisterInput,
} from "@cubby/schemas/device-fields";
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { currentDeliveryStateKey } from "~/domains/observability/server/repo/delivery-live-activity";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  deliveryLiveActivityRegistration,
  device,
  deviceAlertDelivery,
  deviceInstall,
} from "~/server/db/schema";
import { withTokensScrubbed } from "~/server/generic/push/repo/apns";
import { sendDeviceAlert } from "~/server/generic/push/repo/delivery";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

type Registration = z.infer<typeof devicePushRegistration>;

export async function registerDevicePush(
  db: Database,
  actor: ActorContext,
  sessionId: string | null,
  input: Pick<Registration, "token" | "environment" | "appIdentity"> & {
    enabled: boolean;
  },
) {
  if (!actor.deviceInstallId || !actor.deviceId || !sessionId)
    throw new Error(
      "Notification registration requires this install and an active app login.",
    );
  const owner = await currentMemberLedgerParty(db, actor);
  if (!owner)
    throw new Error(
      "Link this login to a household member before enabling notifications.",
    );
  return withTokensScrubbed([input.token], () =>
    withTransactionDatabase(db, async (tx) => {
      const [existing] = await getDb(tx)
        .select()
        .from(deviceInstall)
        .where(
          and(
            eq(deviceInstall.id, actor.deviceInstallId!),
            notDeleted(deviceInstall),
          ),
        )
        .for("update");
      if (!existing)
        throw new Error("This install must belong to the signed-in member.");
      const [parent] = await getDb(tx)
        .select({ id: device.id })
        .from(device)
        .where(
          and(
            eq(device.id, existing.deviceId),
            eq(device.ledgerPartyId, owner.id),
            notDeleted(device),
          ),
        )
        .limit(1);
      if (!parent)
        throw new Error("This install must belong to the signed-in member.");
      const previous = devicePushRegistration.safeParse(
        existing.pushRegistration,
      ).data;
      const same =
        previous &&
        previous.token === input.token &&
        previous.userId === actor.userId &&
        previous.sessionId === sessionId &&
        previous.environment === input.environment &&
        previous.appIdentity === input.appIdentity;
      const registration = devicePushRegistration.parse({
        ...input,
        userId: actor.userId,
        sessionId,
        generation: same ? previous.generation : crypto.randomUUID(),
      });
      await getDb(tx)
        .update(deviceInstall)
        .set({
          pushRegistration: registration,
          backgroundAlerts: input.enabled,
          pushLastError: null,
        })
        .where(eq(deviceInstall.id, existing.id));
      // Pending deliveries may move between registrations for the same member.
      if (!same && previous?.userId === actor.userId && input.enabled) {
        await getDb(tx)
          .update(deviceAlertDelivery)
          .set({ registration: registration.generation, claimToken: null })
          .where(
            and(
              eq(deviceAlertDelivery.deviceId, existing.id),
              sql`${deviceAlertDelivery.acceptedAt} IS NULL`,
            ),
          );
      } else if (!same || !input.enabled)
        await getDb(tx)
          .delete(deviceAlertDelivery)
          .where(
            and(
              eq(deviceAlertDelivery.deviceId, existing.id),
              sql`${deviceAlertDelivery.acceptedAt} IS NULL`,
            ),
          );
      return { registered: true };
    }),
  );
}

export async function endDevicePush(db: Database, actor: ActorContext) {
  if (!actor.deviceInstallId) return { registered: false };
  await withTransactionDatabase(db, async (tx) => {
    const updated = await getDb(tx)
      .update(deviceInstall)
      .set({ pushRegistration: null, backgroundAlerts: false })
      .where(
        and(
          eq(deviceInstall.id, actor.deviceInstallId!),
          sql`${deviceInstall.pushRegistration}->>'userId' = ${actor.userId}`,
        ),
      )
      .returning({ id: deviceInstall.id });
    if (!updated.length) return;
    await getDb(tx)
      .delete(deviceAlertDelivery)
      .where(
        and(
          eq(deviceAlertDelivery.deviceId, actor.deviceInstallId!),
          sql`${deviceAlertDelivery.acceptedAt} IS NULL`,
        ),
      );
  });
  return { registered: false };
}

export async function testDevicePush(db: Database, code: string) {
  return sendDeviceAlert(
    db,
    await resolveOrThrow(db, "deviceInstall", code),
    {
      aps: {
        alert: {
          title: "Cubby test notification",
          body: "Notifications are working on this device.",
        },
        sound: "default",
      },
      backgroundResults: true,
    },
    crypto.randomUUID(),
  );
}

/** The one delivery Activity the server believes an install is showing, or its dismissal. */
type DeliveryActivityLifecycle = Pick<
  typeof deliveryLiveActivityRegistration.$inferSelect,
  | "activityToken"
  | "activitySessionId"
  | "activityState"
  | "startRequestedAt"
  | "dismissedStateKey"
  | "lastStateKey"
>;

const IDLE_LIFECYCLE: DeliveryActivityLifecycle = {
  activityToken: null,
  activitySessionId: null,
  activityState: "idle",
  startRequestedAt: null,
  dismissedStateKey: null,
  lastStateKey: null,
};

/** Far more than can still have a report in flight. */
const MAX_RETIRED_SESSIONS = 32;

function retireSession(retired: readonly string[], sessionId: string) {
  return retired.includes(sessionId)
    ? [...retired]
    : [...retired, sessionId].slice(-MAX_RETIRED_SESSIONS);
}

/**
 * Apply one device report to the held lifecycle. A session is retired once the
 * device reports it over, and nothing a retired session reports later counts: a
 * delayed token cannot replace its successor, and a retried dismissal cannot
 * capture deliveries that arrived since. `lastStateKey` always belongs to
 * `activitySessionId`.
 */
function applyDeliveryActivityReport(
  held: DeliveryActivityLifecycle,
  retired: readonly string[],
  input: DeliveryLiveActivityRegisterInput,
  currentStateKey: string | null,
): { lifecycle: DeliveryActivityLifecycle; retired: readonly string[] } {
  const unchanged = { lifecycle: held, retired };
  if (typeof input.activityToken === "string") {
    const activitySessionId =
      input.activitySessionId ?? held.activitySessionId ?? crypto.randomUUID();
    if (retired.includes(activitySessionId)) return unchanged;
    return {
      lifecycle: {
        activityToken: input.activityToken,
        activitySessionId,
        activityState: "active",
        startRequestedAt: null,
        dismissedStateKey: null,
        lastStateKey:
          held.activitySessionId === activitySessionId
            ? held.lastStateKey
            : null,
      },
      retired,
    };
  }

  if (input.dismissedSessionId) {
    if (retired.includes(input.dismissedSessionId)) return unchanged;
    const sameSession = held.activitySessionId === input.dismissedSessionId;
    const anotherIsLive =
      !sameSession &&
      (held.activityState === "starting" || held.activityState === "active");
    const nextRetired = retireSession(retired, input.dismissedSessionId);
    // Keep the live session intact, and retire the dismissed one so a delayed
    // token for it can never revive and overwrite the live session.
    if (anotherIsLive) return { lifecycle: held, retired: nextRetired };
    // An earlier dismissal keeps the state it captured.
    if (held.activityState === "dismissed")
      return { lifecycle: held, retired: nextRetired };
    return {
      lifecycle: {
        ...IDLE_LIFECYCLE,
        activityState: "dismissed",
        // Prefer the state APNs last delivered to this Activity: a delivery the member
        // never saw must still start a new one. An unregistered Activity has none.
        dismissedStateKey:
          (sameSession ? held.lastStateKey : null) ?? currentStateKey,
      },
      retired: nextRetired,
    };
  }

  if (input.activityToken === null) {
    const endedSessionId = input.activitySessionId ?? held.activitySessionId;
    return {
      lifecycle:
        held.activityState !== "dismissed" &&
        held.activitySessionId === endedSessionId
          ? IDLE_LIFECYCLE
          : held,
      // Retired even when the server never held it: its token may still be in flight.
      retired: endedSessionId
        ? retireSession(retired, endedSessionId)
        : retired,
    };
  }

  return unchanged;
}

/**
 * Register or update an install's ActivityKit tokens and lifecycle for the
 * consolidated delivery Live Activity. Independent of `UNUserNotificationCenter`
 * alert permission.
 */
export async function registerDeliveryLiveActivity(
  db: Database,
  actor: ActorContext,
  sessionId: string | null,
  rawInput: DeliveryLiveActivityRegisterInput,
  { now = new Date() }: { now?: Date } = {},
) {
  const input = deliveryLiveActivityRegisterInput.parse(rawInput);
  if (!actor.deviceInstallId || !actor.deviceId || !sessionId)
    throw new Error(
      "Delivery Live Activity registration requires this install and an active app login.",
    );
  const owner = await currentMemberLedgerParty(db, actor);
  if (!owner)
    throw new Error(
      "Link this login to a household member before enabling delivery Live Activities.",
    );
  // Capture what the member is dismissing now. Deferring this to a later sync would
  // also dismiss deliveries that arrive in between, such as overnight.
  const currentStateKey = input.dismissedSessionId
    ? await currentDeliveryStateKey(db, owner, now)
    : null;
  const secrets = [input.pushToStartToken, input.activityToken].filter(
    (token): token is string => typeof token === "string" && token.length > 0,
  );
  return withTokensScrubbed(secrets, () =>
    withTransactionDatabase(db, async (tx) => {
      const [install] = await getDb(tx)
        .select({ id: deviceInstall.id, deviceId: deviceInstall.deviceId })
        .from(deviceInstall)
        .where(
          and(
            eq(deviceInstall.id, actor.deviceInstallId!),
            notDeleted(deviceInstall),
          ),
        )
        .for("update");
      if (!install)
        throw new Error("This install must belong to the signed-in member.");
      const [parent] = await getDb(tx)
        .select({ id: device.id })
        .from(device)
        .where(
          and(
            eq(device.id, install.deviceId),
            eq(device.ledgerPartyId, owner.id),
            notDeleted(device),
          ),
        )
        .limit(1);
      if (!parent)
        throw new Error("This install must belong to the signed-in member.");

      const [existing] = await getDb(tx)
        .select()
        .from(deliveryLiveActivityRegistration)
        .where(eq(deliveryLiveActivityRegistration.deviceId, install.id))
        .for("update");

      const sameOwner =
        existing &&
        existing.userId === actor.userId &&
        existing.apnsEnvironment === input.environment &&
        existing.appIdentity === input.appIdentity;

      const nextPushToStart =
        input.pushToStartToken ??
        (sameOwner ? existing.pushToStartToken : null);

      const held = sameOwner ? existing : IDLE_LIFECYCLE;
      const { lifecycle: next, retired } = applyDeliveryActivityReport(
        held,
        existing?.retiredSessionIds ?? [],
        input,
        currentStateKey,
      );
      const activityRegistered =
        next.activityToken !== null &&
        (next.activityToken !== held.activityToken ||
          next.activitySessionId !== held.activitySessionId ||
          next.activityState !== held.activityState);
      const startTokenChanged =
        nextPushToStart !== null &&
        nextPushToStart !== (sameOwner ? existing.pushToStartToken : null);
      const lifecycle = {
        activityToken: next.activityToken,
        activitySessionId: next.activitySessionId,
        activityState: next.activityState,
        startRequestedAt: next.startRequestedAt,
        dismissedStateKey: next.dismissedStateKey,
        lastStateKey: next.lastStateKey,
      } satisfies DeliveryActivityLifecycle;

      const sameGeneration =
        sameOwner &&
        existing.sessionId === sessionId &&
        existing.pushToStartToken === nextPushToStart &&
        existing.activityToken === next.activityToken &&
        existing.activitySessionId === next.activitySessionId &&
        existing.activityState === next.activityState;
      const generation = sameGeneration
        ? existing.generation
        : crypto.randomUUID();
      const persistedSecrets = [
        ...secrets,
        existing?.pushToStartToken,
        existing?.activityToken,
        nextPushToStart,
        next.activityToken,
      ].filter(
        (token): token is string =>
          typeof token === "string" && token.length > 0,
      );

      await withTokensScrubbed(persistedSecrets, async () => {
        if (existing) {
          await getDb(tx)
            .update(deliveryLiveActivityRegistration)
            .set({
              userId: actor.userId,
              sessionId,
              generation,
              apnsEnvironment: input.environment,
              appIdentity: input.appIdentity,
              pushToStartToken: nextPushToStart,
              ...lifecycle,
              retiredSessionIds: [...retired],
              lastError: null,
              nextAttemptAt: null,
              updatedAt: now,
            })
            .where(eq(deliveryLiveActivityRegistration.id, existing.id));
        } else {
          await getDb(tx)
            .insert(deliveryLiveActivityRegistration)
            .values({
              deviceId: install.id,
              userId: actor.userId,
              sessionId,
              generation,
              apnsEnvironment: input.environment,
              appIdentity: input.appIdentity,
              pushToStartToken: nextPushToStart,
              ...lifecycle,
              retiredSessionIds: [...retired],
            });
        }
      });

      if (activityRegistered || startTokenChanged) {
        await runAfterCommit(tx, async () => {
          await enqueueBackgroundJob({
            version: BACKGROUND_JOB_MESSAGE_VERSION,
            kind: "push_deliver",
          });
        });
      }

      return { registered: Boolean(nextPushToStart || next.activityToken) };
    }),
  );
}

/**
 * Clear an install's delivery Live Activity tokens. Passing `sessionId` retires
 * that ended Activity, dropping its update token if the server still holds it,
 * and retains `pushToStartToken`; omitting it (sign-out) deletes the whole
 * registration row.
 */
export async function clearDeliveryLiveActivity(
  db: Database,
  actor: ActorContext,
  input: { sessionId?: string } | null,
) {
  if (!actor.deviceInstallId) return { registered: false };
  await withTransactionDatabase(db, async (tx) => {
    if (input?.sessionId) {
      const [held] = await getDb(tx)
        .select()
        .from(deliveryLiveActivityRegistration)
        .where(
          and(
            eq(
              deliveryLiveActivityRegistration.deviceId,
              actor.deviceInstallId!,
            ),
            eq(deliveryLiveActivityRegistration.userId, actor.userId),
          ),
        )
        .for("update");
      if (!held) return;
      await getDb(tx)
        .update(deliveryLiveActivityRegistration)
        .set({
          retiredSessionIds: retireSession(
            held.retiredSessionIds,
            input.sessionId,
          ),
          // A new generation discards the result of any push still in flight for this session.
          ...(held.activitySessionId === input.sessionId
            ? { ...IDLE_LIFECYCLE, generation: crypto.randomUUID() }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(deliveryLiveActivityRegistration.id, held.id));
      return;
    }
    await getDb(tx)
      .delete(deliveryLiveActivityRegistration)
      .where(
        and(
          eq(deliveryLiveActivityRegistration.deviceId, actor.deviceInstallId!),
          eq(deliveryLiveActivityRegistration.userId, actor.userId),
        ),
      );
  });
  return { registered: false };
}
