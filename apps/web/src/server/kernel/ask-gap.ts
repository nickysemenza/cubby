/**
 * How an owed answer reads once Cubby cannot produce it on its own (ADR 0029
 * section 8). An `unknown` ask, or one out of attempts, is a gap whose actor
 * is the member. An ask a member gave up on, or one the provider rejected for
 * its content, is settled: it is not Stuck and not member work, and the record
 * shows it with an action to ask again. Actions are decisions on the ask's
 * subject: `retry` accepts a possible repeat charge or re-queues one that
 * failed, was rejected or was given up; `abandoned` gives up.
 */
import type { KernelGap, KernelGapAction } from "@cubby/schemas/kernel/stage";

import { storedContentRejection } from "~/server/kernel/ask-rejection";

export const ASK_OUTCOME_FIELD = "outcome";
export const askOutcomes = ["retry", "abandoned"] as const;
export type AskOutcome = (typeof askOutcomes)[number];

/** The decision subject of an owed answer. */
export const askSubject = (inputHash: string) => `ask:${inputHash}`;
export const askOfSubject = (subject: string) =>
  subject.startsWith("ask:") ? subject.slice("ask:".length) : null;

export type AskCondition = {
  inputHash: string;
  state: string;
  attempts: number;
  maxAttempts: number;
  cancelled: boolean;
  /** A hosted Ask's host decides its retries, rejections included. */
  hosted: boolean;
  lastError: string | null;
};

const action = (
  inputHash: string,
  value: AskOutcome,
  label: string,
): KernelGapAction => ({
  channel: "assignment",
  kind: "set",
  subject: askSubject(inputHash),
  field: ASK_OUTCOME_FIELD,
  value,
  label,
});

/** Answered calls leave no owed-call state, including before a scope reruns. */
export function askGapState(
  ask: Pick<AskCondition, "state" | "cancelled">,
): KernelGap["askState"] {
  if (ask.cancelled) return "abandoned";
  switch (ask.state) {
    case "queued":
      return "queued";
    case "sent":
      return "sent";
    case "unknown":
      return "unknown";
    default:
      return null;
  }
}

/**
 * The provider's reason when a non-hosted Ask spent its attempts on a
 * rejection of its content: the same input meets it again, so the Ask is
 * settled (`settleSent` spends every attempt on it).
 */
const askRejection = (ask: AskCondition): string | null =>
  !ask.cancelled &&
  !ask.hosted &&
  ask.state === "queued" &&
  ask.attempts >= ask.maxAttempts
    ? storedContentRejection(ask.lastError)
    : null;

/** Whether the ask counts toward Stuck: unknown, or out of attempts, and not settled. */
export const askIsStuck = (ask: AskCondition) =>
  !ask.cancelled &&
  (ask.state === "unknown" ||
    (ask.state === "queued" &&
      ask.attempts >= ask.maxAttempts &&
      askRejection(ask) === null));

/**
 * Given up before anything was sent: Cubby cancelled it, a refusal before
 * sending spending no attempt. A scope that still needs it asks again.
 */
const cancelledUnsent = (ask: AskCondition) =>
  ask.cancelled && ask.state === "queued" && ask.attempts === 0;

/** Whether the ask is settled without an answer: given up, or rejected. */
export const askSettled = (ask: AskCondition) =>
  (ask.cancelled && !cancelledUnsent(ask)) || askRejection(ask) !== null;

const answerGap = (
  ask: AskCondition,
  input: string,
  since: string | null,
  actions: KernelGapAction[],
): KernelGap => ({
  kind: "answer",
  input,
  actor: "you",
  since,
  until: null,
  actions,
  inputHash: ask.inputHash,
  askState: askGapState(ask),
});

/** The member's gap for an ask Cubby cannot settle alone; null while Cubby still can, or once settled. */
export function askMemberGap(
  ask: AskCondition,
  label: string,
  since: string | null = null,
): KernelGap | null {
  if (ask.cancelled || askRejection(ask) !== null) return null;
  if (ask.state === "unknown")
    return answerGap(
      ask,
      `${label}: the request was sent and its outcome is unknown`,
      since,
      [
        action(ask.inputHash, "retry", "Ask again (may charge again)"),
        action(ask.inputHash, "abandoned", "Give up on this answer"),
      ],
    );
  if (ask.state === "queued" && ask.attempts >= ask.maxAttempts)
    return answerGap(ask, `${label}: failed ${ask.attempts} times`, since, [
      action(ask.inputHash, "retry", "Try again"),
      action(ask.inputHash, "abandoned", "Give up on this answer"),
    ]);
  return null;
}

/**
 * How a record shows a settled ask: its reason and the action to ask again.
 * It is not member work: stored gaps and Needs you leave it out, and it does
 * not set the record's stage.
 */
export function askSettledGap(
  ask: AskCondition,
  label: string,
  since: string | null = null,
): KernelGap | null {
  if (!askSettled(ask)) return null;
  const rejection = askRejection(ask);
  if (rejection !== null)
    return answerGap(
      ask,
      `${label}: the provider rejected the request: ${rejection}`,
      since,
      [action(ask.inputHash, "retry", "Ask again")],
    );
  return answerGap(ask, `${label}, which was given up`, since, [
    action(
      ask.inputHash,
      "retry",
      ask.state === "unknown" ? "Ask again (may charge again)" : "Ask again",
    ),
  ]);
}
