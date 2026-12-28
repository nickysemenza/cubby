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

/** Which workflow produced the write. Independent of identity and permissions. */
export const writeSourceSchema = z.enum([
  "chrome_capture",
  "native_capture",
  "capture",
  "pi_repair",
  "approved_repair",
  "repair_undo",
  "bank_booking",
]);
export type WriteSource = z.infer<typeof writeSourceSchema>;
export const writeSourceLabels: Record<WriteSource, string> = {
  chrome_capture: "Chrome Capture",
  native_capture: "Native Capture",
  capture: "Cubby Capture",
  pi_repair: "Pi automatic repair",
  approved_repair: "Member-approved repair",
  repair_undo: "Repair undo",
  bank_booking: "Booked from bank charge",
};
const CLIENT_APP_NAMES: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  "claude-ai": "Claude",
  codex: "Codex",
  "codex-mcp-client": "Codex",
};

/**
 * The app behind a reported client name: `claude-code/2.1` reads "Claude Code".
 * An unknown name keeps its own words, without the version.
 */
export function clientAppName(reported: string): string {
  const name = reported.replace(/\/v?\d\S*$/u, "").trim() || reported;
  return CLIENT_APP_NAMES[name.toLowerCase()] ?? name;
}

export interface ActorAttribution {
  writeSource?: WriteSource;
  /** Verified producer when a session or the Pi acts for a member. */
  agentId?: string | null;
  /** Dispatch generation from the verified Pi delegation. */
  generation?: string;
  /** Groups session receipts without granting Run execution authority. */
  receiptRunId?: RunId;
  oauthClientId: string | null;
  /** The app name the client reported. An untrusted label, never authorization. */
  clientName?: string | null;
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
    ...(attribution.writeSource && { writeSource: attribution.writeSource }),
    agentId: attribution.agentId ?? null,
    ...(attribution.generation && { generation: attribution.generation }),
    oauthClientId: attribution.oauthClientId ?? null,
    ...(attribution.clientName && { clientName: attribution.clientName }),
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
