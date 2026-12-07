import { z } from "zod";
import { SYSTEM_USER_ID } from "./identifier-fields";
import type { DeviceId, DeviceInstallId, RunId, UserId } from "./identifiers";

/**
 * How a write entered the app. Who and what did it are separate columns:
 * `oauthClientId` names the MCP client (Claude, ChatGPT, Codex, the import-run agent),
 * `deviceId` names the physical Apple Device and `deviceInstallId` names the
 * specific app install (`X-Cubby-Device`), and `runId` names the Run that
 * grouped the work. `system` is only for work with no user present
 * (crons, retries); anything a member starts is attributed to that member.
 */
export const AUDIT_CHANNELS = [
  "web",
  "api",
  "mcp",
  "caldav",
  "system",
] as const;
export const auditChannelSchema = z.enum(AUDIT_CHANNELS);
export type AuditChannel = z.infer<typeof auditChannelSchema>;

export interface ActorAttribution {
  /** Verified producer when a session or the Pi acts for a member. */
  agentId?: string | null;
  /** Dispatch generation from the verified Pi delegation. */
  generation?: string;
  /** Groups session receipts without granting Run execution authority. */
  receiptRunId?: RunId;
  oauthClientId: string | null;
  deviceId: DeviceId | null;
  deviceInstallId?: DeviceInstallId | null;
  runId: RunId | null;
}

export interface ActorContext extends ActorAttribution {
  userId: UserId;
  channel: AuditChannel;
  deviceInstallId: DeviceInstallId | null;
}

export function buildActorContext(
  userId: UserId,
  channel: AuditChannel = "web",
  attribution: Partial<ActorAttribution> = {},
): ActorContext {
  return {
    userId,
    channel,
    agentId: attribution.agentId ?? null,
    ...(attribution.generation && { generation: attribution.generation }),
    oauthClientId: attribution.oauthClientId ?? null,
    deviceId: attribution.deviceId ?? null,
    deviceInstallId: attribution.deviceInstallId ?? null,
    runId: attribution.runId ?? null,
  };
}

/**
 * The actor for work with nobody behind it: crons, retries, scheduled
 * refreshes. Work a member starts (a backfill button) stays attributed to
 * that member. The reserved user exists in the production database.
 */
export const systemActor = (): ActorContext =>
  buildActorContext(SYSTEM_USER_ID, "system");

/** The actor with `runId` set, unless an enclosing run already owns the work. */
export function actorInRun(actor: ActorContext, runId: RunId): ActorContext {
  return actor.runId ? actor : { ...actor, runId };
}
