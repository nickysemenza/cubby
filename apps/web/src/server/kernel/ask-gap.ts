import { entitySchema } from "@cubby/schemas/entity";
import type { KernelGap, KernelGapAction } from "@cubby/schemas/kernel/stage";
/** Owed and settled Ask gaps, and the stuck Asks the runner retries. */
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openAskWorkWhere } from "~/server/db/kernel-schema";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  hostedTurnRetiringSql,
  PURCHASE_AGENT_TURN_FEATURE,
} from "~/server/domains/run/repo/run-work-retirement";
import {
  askAutomaticRetryRecorded,
  askStuckSql,
  askRecoveryPolicies,
  askRunOwnerMode,
  askFeatureIn,
  askRunFinished,
  askRunPaused,
  settledWithoutAnswer,
  storedContentRejection,
  terminalAskRecovery,
  terminalAskRecoveryAt,
} from "~/server/kernel/ask-rejection";
import { isoText } from "~/server/kernel/sql-time";

import type { KernelRegistry } from "./registry";
import { NO_COST_ASK_ROUTES, noCostAskRoute, RECORD_WAITER } from "./vocab";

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
  !settledWithoutAnswer(ask.lastError) &&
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
  settledWithoutAnswer(ask.lastError) ||
  (ask.cancelled && !cancelledUnsent(ask)) ||
  askRejection(ask) !== null;

const answerGap = (
  ask: AskCondition,
  input: string,
  since: string | null,
  actions: KernelGapAction[],
): KernelGap => ({
  kind: "answer",
  input,
  actor: "agent",
  workClass: "agent_work",
  holdKind: null,
  cause: "ask.blocked",
  roster: "stable",
  since,
  until: null,
  actions,
  inputHash: ask.inputHash,
  askState: askGapState(ask),
});

/** An unanswered Ask that needs intervention. */
export function askBlockedGap(
  ask: AskCondition,
  label: string,
  since: string | null = null,
): KernelGap | null {
  if (
    ask.cancelled ||
    askRejection(ask) !== null ||
    settledWithoutAnswer(ask.lastError)
  )
    return null;
  if (ask.state === "unknown")
    return answerGap(
      ask,
      `${label}: the request was sent and its outcome is unknown`,
      since,
      [
        action(ask.inputHash, "retry", "Ask again"),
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
  if (settledWithoutAnswer(ask.lastError))
    return answerGap(ask, `${label}: the answer could not be obtained`, since, [
      action(ask.inputHash, "retry", "Ask again"),
    ]);
  const rejection = askRejection(ask);
  if (rejection !== null)
    return answerGap(
      ask,
      `${label}: the provider rejected the request: ${rejection}`,
      since,
      [action(ask.inputHash, "retry", "Ask again")],
    );
  return answerGap(ask, `${label}, which was given up`, since, [
    action(ask.inputHash, "retry", "Ask again"),
  ]);
}

/** The first visible record for one retained Ask, selected through its live waiter index. */
export const askRetryTarget = (
  askId: SQL,
  memberPartyId: string | null | undefined,
) => sql`
      SELECT e.kind, e.shortcode, e.id FROM "AskScope" waiter
      CROSS JOIN LATERAL (
        SELECT CASE WHEN pg_input_is_valid(split_part(waiter."scopeKey", ':', 2), ${"uuid"})
          THEN split_part(waiter."scopeKey", ':', 2)::uuid END AS id,
          split_part(waiter."scopeKey", ':', 1) AS kind
        WHERE waiter."scopeKind" IN (${RECORD_WAITER}, 'fields', 'quality')
        UNION ALL
        SELECT waiter."runId", ${entitySchema.enum.run}::text WHERE waiter."runId" IS NOT NULL
        UNION ALL
        SELECT k."entityId", k.entity FROM "RecordKey" k
        WHERE k."scopeKind" = waiter."scopeKind" AND k."scopeKey" = waiter."scopeKey"
          AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
      ) ref
      JOIN "Entity" e ON e.id = ref.id AND e.kind = ref.kind
      WHERE waiter."askId" = ${askId} AND waiter."cancelledAt" IS NULL
        AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL AND e.shortcode IS NOT NULL
        AND (${memberPartyId === undefined} OR e.kind <> ${entitySchema.enum.email}::text OR EXISTS (
          SELECT FROM "Email" mail WHERE mail.id = e.id AND ${notDeleted("mail")} AND mail."ledgerPartyId" = ${memberPartyId ?? null}::uuid
        ))
        AND (${memberPartyId === undefined} OR e.kind <> ${entitySchema.enum.run}::text OR EXISTS (
          SELECT FROM "Run" run WHERE run.id = e.id AND ${notDeleted("run")}
            AND (run."ledgerPartyId" IS NULL OR run."ledgerPartyId" = ${memberPartyId ?? null}::uuid)
        ))
      ORDER BY (e.kind = ${entitySchema.enum.run}::text), (e.kind = 'imageJob'), e.kind, e.shortcode
      LIMIT 1
`;

/**
 * Stuck Asks and the visible record that shows each. An Ask without a pinned
 * included route gets one automatic retry; after it, or on a pinned route,
 * the Ask stays an ordinary answer gap with its own retry and give-up actions.
 */
export async function readAskRetryWork(
  db: RepositoryQueryInput,
  registry: KernelRegistry,
  memberPartyId: string | null | undefined,
  options: { automaticOnly?: boolean; limit?: number } = {},
) {
  const recovery = askRecoveryPolicies(registry.asks.values());
  const { rows } = await repositoryQueries(db).execute<{
    feature: string;
    inputHash: string;
    state: string;
    attempts: number;
    maxAttempts: number;
    hosted: boolean;
    lastError: string | null;
    includedRoute: string | null;
    since: string;
    entity: string;
    shortcode: string;
    entityId: string;
    automaticallyRetried: boolean;
  }>(sql`
    SELECT a.feature, a."inputHash", a.state, a.attempts, a."maxAttempts", a.hosted,
      ${options.automaticOnly ? sql`NULL::text` : sql`a."lastError"`} AS "lastError",
      a."includedRoute",
      ${isoText(sql`coalesce(a."sentAt", a."createdAt")`)} AS since,
      target.kind AS entity, target.shortcode, target.id AS "entityId",
      ${options.automaticOnly ? sql`false` : askAutomaticRetryRecorded(sql`a`)} AS "automaticallyRetried"
    FROM (
      SELECT * FROM "Ask" a
      WHERE ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
        AND ${askStuckSql(sql`a`)}
        ${
          options.automaticOnly
            ? sql`AND (a."includedRoute" IS NULL OR NOT (a."includedRoute" = ANY(${textArrayParam(NO_COST_ASK_ROUTES)})))
        AND NOT ${askAutomaticRetryRecorded(sql`a`)}`
            : sql``
        }
        AND (a.feature <> ${PURCHASE_AGENT_TURN_FEATURE} OR NOT ${hostedTurnRetiringSql(sql`a.id`)})
        AND NOT (${askFeatureIn(sql`a`, recovery.runOwned)} AND (${askRunPaused(sql`a`, askRunOwnerMode(sql`a`, recovery))} OR ${askRunFinished(sql`a`)}))
        AND NOT (${terminalAskRecovery(sql`a`, recovery)} AND ${terminalAskRecoveryAt(sql`a`)} <= now())
        AND NOT coalesce(a."claimDeadline" > now(), false)
      OFFSET 0
    ) a
    CROSS JOIN LATERAL (${askRetryTarget(sql`a.id`, memberPartyId)}) target
    ORDER BY since, a."inputHash"
    ${options.limit !== undefined ? sql`LIMIT ${options.limit}` : sql``}`);
  const automatic: typeof rows = [];
  const held: ((typeof rows)[number] & { gap: KernelGap })[] = [];
  for (const row of rows) {
    if (noCostAskRoute(row.includedRoute) === null && !row.automaticallyRetried)
      automatic.push(row);
    else {
      const gap = askBlockedGap(
        { ...row, cancelled: false },
        registry.asks.get(row.feature)?.label ?? row.feature,
        row.since,
      );
      if (gap) held.push({ ...row, gap });
    }
  }
  return { automatic, held };
}
