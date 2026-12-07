import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import {
  mailReclassifyRunInput,
  sweepRunInput,
} from "@cubby/schemas/run-fields";
import { z } from "zod";

import type { run as runTable } from "~/server/db/retained-tables";
import type { retainedMailDiscoveryScope } from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import { retryDoCall } from "~/server/lib/do-retry";
import { getRunStub } from "~/server/machinery/client";
import type { HostedRunPurpose } from "~/server/machinery/run/rpc";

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
 * Start or resume a RunDO-hosted Run after Neon commit.
 * Handles fresh starts, parked resumes, and post-teardown retries transparently.
 */
export async function startOrResumeRunActor(input: {
  runId: string;
  purpose: HostedRunPurpose;
  generation: number;
  trigger: "manual" | "scheduled" | "event" | "backfill";
  memberRequested: boolean;
  actorInput: Record<string, unknown>;
  /** Current Neon Run.commitSeq so restarted/resumed actors never replay stale seqs. */
  commitSeqBase?: number;
  initialCursor?: Record<string, unknown>;
  runAfterMs?: number;
  event?: Record<string, unknown>;
  drainAdmitted?: boolean;
  reason?: string;
  preferStart?: boolean;
}): Promise<void> {
  const stub = getRunStub(input.runId);
  if (!stub) return;
  const commitSeqBase = Math.max(0, input.commitSeqBase ?? 0);
  await retryDoCall(
    async () => {
      if (input.preferStart) {
        const started = await stub.start({
          runId: input.runId,
          purpose: input.purpose,
          generation: input.generation,
          trigger: input.trigger,
          memberRequested: input.memberRequested,
          commitSeqBase,
          neonRowConfirmed: true,
          input: input.actorInput,
          ...(input.initialCursor
            ? { initialCursor: input.initialCursor }
            : {}),
          ...(input.runAfterMs !== undefined
            ? { runAfterMs: input.runAfterMs }
            : {}),
        });
        if (started.status !== "running") {
          await stub.resume({
            generation: input.generation,
            memberRequested: input.memberRequested,
            commitSeqBase,
            ...(input.runAfterMs !== undefined
              ? { runAfterMs: input.runAfterMs }
              : {}),
            reason: input.reason ?? "launch",
          });
        } else if (input.memberRequested && !started.memberRequested) {
          await stub.promote(input.generation);
        }
        if (input.event) {
          await stub.enqueueEvent(input.event, {
            generation: input.generation,
            memberRequested: input.memberRequested,
            drainAdmitted: input.drainAdmitted,
            runAfterMs: input.runAfterMs,
          });
        }
        return;
      }
      const resumed = await stub.resume({
        generation: input.generation,
        memberRequested: input.memberRequested,
        commitSeqBase,
        ...(input.runAfterMs !== undefined
          ? { runAfterMs: input.runAfterMs }
          : {}),
        reason: input.reason ?? "resume",
      });
      if (resumed.status === "empty") {
        await stub.start({
          runId: input.runId,
          purpose: input.purpose,
          generation: input.generation,
          trigger: input.trigger,
          memberRequested: input.memberRequested,
          commitSeqBase,
          neonRowConfirmed: true,
          input: input.actorInput,
          ...(input.initialCursor
            ? { initialCursor: input.initialCursor }
            : {}),
          ...(input.runAfterMs !== undefined
            ? { runAfterMs: input.runAfterMs }
            : {}),
        });
      }
      if (input.event) {
        await stub.enqueueEvent(input.event, {
          generation: input.generation,
          memberRequested: input.memberRequested,
          drainAdmitted: input.drainAdmitted,
          runAfterMs: input.runAfterMs,
        });
      }
    },
    { maxAttempts: 3 },
  );
}
