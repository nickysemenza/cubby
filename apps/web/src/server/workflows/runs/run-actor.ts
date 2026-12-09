import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import {
  mailReclassifyRunInput,
  sweepRunInput,
} from "@cubby/schemas/run-fields";
import { z } from "zod";

import type { run as runTable } from "~/server/db/retained-tables";
import type { retainedMailDiscoveryScope } from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  type HostedRunStepPurpose,
} from "~/server/worker/background-jobs";

export function toRunActorTrigger(
  trigger: string,
): "manual" | "scheduled" | "event" | "backfill" {
  if (
    trigger === "manual" ||
    trigger === "scheduled" ||
    trigger === "backfill"
  ) {
    return trigger;
  }
  if (trigger === "foreground") return "manual";
  return "event";
}

export function buildRunActorInput(
  owner: Pick<
    typeof runTable.$inferSelect,
    "purpose" | "actorUserId" | "ledgerPartyId" | "input"
  > & {
    agentSessionId?: string | null;
    dispatchEventId?: string | null;
  },
  scope?: ReturnType<typeof retainedMailDiscoveryScope>,
): Record<string, unknown> {
  if (owner.purpose === "mail_discovery") {
    const parsed = mailboxDiscoveryInput.safeParse(owner.input).data;
    return {
      kind: "mail_discovery",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      mailboxId: parsed?.mailboxId ?? null,
      broadMail: scope?.kind === "mailbox" && scope.mode === "broad",
    };
  }
  if (owner.purpose === "mail_reclassify") {
    const parsed = mailReclassifyRunInput.safeParse(owner.input).data;
    return {
      kind: "mail_reclassify",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      mailboxId: parsed?.mailboxId ?? null,
      mode: parsed?.mode ?? "relevance",
      retained: parsed?.retained === true,
      fallback: parsed?.fallback === true,
    };
  }
  if (owner.purpose === "sweep") {
    const parsed = sweepRunInput.safeParse(owner.input).data;
    return {
      kind: "sweep",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      families: parsed?.families.map((entry) => entry.family) ?? [],
    };
  }
  if (owner.purpose === "maintenance") {
    return {
      kind: "maintenance",
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
    };
  }
  if (owner.purpose === "mail_import" || owner.purpose === "photo_inventory") {
    return {
      kind: owner.purpose,
      actorUserId: owner.actorUserId,
      ledgerPartyId: owner.ledgerPartyId,
      ...(owner.agentSessionId ? { agentSessionId: owner.agentSessionId } : {}),
      ...(owner.dispatchEventId
        ? { dispatchEventId: owner.dispatchEventId }
        : {}),
    };
  }
  const base =
    z.record(z.string(), z.unknown()).safeParse(owner.input).data ?? {};
  return {
    ...base,
    kind: owner.purpose,
    actorUserId: owner.actorUserId,
    ledgerPartyId: owner.ledgerPartyId,
  };
}

/**
 * Enqueue an idempotent direct `run_step` job onto `BACKGROUND_QUEUE` after a
 * Postgres Run state transition commits.
 */
export async function startOrResumeRunActor(input: {
  runId: string;
  purpose: HostedRunStepPurpose;
  generation: number;
  trigger: "manual" | "scheduled" | "event" | "backfill";
  memberRequested: boolean;
  actorInput: Record<string, unknown>;
  /** Legacy WAL sequence parameter retained as optional for transitional callers. */
  commitSeqBase?: number;
  initialCursor?: Record<string, unknown>;
  runAfterMs?: number;
  event?: Record<string, unknown>;
  drainAdmitted?: boolean;
  reason?: string;
  preferStart?: boolean;
}): Promise<void> {
  const delaySeconds =
    input.runAfterMs !== undefined && input.runAfterMs > Date.now()
      ? Math.ceil((input.runAfterMs - Date.now()) / 1_000)
      : undefined;
  await enqueueBackgroundJob(
    {
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId: input.runId,
      purpose: input.purpose,
      reason: input.reason ?? (input.preferStart ? "start" : "resume"),
    },
    delaySeconds !== undefined ? { delaySeconds } : undefined,
  );
}
