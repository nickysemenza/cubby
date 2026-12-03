/**
 * A provider's rejection of an Ask's own content (ADR 0029 section 8): the
 * same input meets it again, so a non-hosted Ask that spent its attempts on
 * one is settled, not Stuck. Read from the stored raw error (`rawError`).
 */
import { askState } from "@cubby/schemas/kernel/machinery";
import {
  HISTORICAL_MAIL_IMPORT_OFF,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openAskWorkWhere } from "~/server/db/kernel-schema";

/**
 * Rejections of the request's own content (malformed, too large, an
 * unsupported or unreadable attachment such as a password-protected PDF).
 */
export const REJECTED_CONTENT = new Set([400, 413, 415, 422]);

const storedCauses = z.object({
  causes: z.array(
    z.object({
      name: z.string().optional(),
      status: z.number().optional(),
      message: z.string().optional(),
    }),
  ),
});

/** The provider's message when a stored raw error rejected the request's content. */
export const storedContentRejection = (raw: string | null): string | null => {
  if (!raw) return null;
  try {
    const parsed = storedCauses.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return (
      parsed.data.causes.find(
        (cause) =>
          cause.name === "ProviderRejectedError" &&
          cause.status !== undefined &&
          REJECTED_CONTENT.has(cause.status),
      )?.message ?? null
    );
  } catch {
    // SILENT: an unparseable stored error is no proven rejection.
    return null;
  }
};

const contentRejectionPath = `$.causes[*] ? (@.name == "ProviderRejectedError" && (${[
  ...REJECTED_CONTENT,
]
  .map((status) => `@.status == ${status}`)
  .join(" || ")}))`;

/** SQL true when an `"Ask"` row settled on a content rejection. */
export const askRejectedSql = (a: SQL): SQL => sql`(NOT ${a}.hosted
  AND ${a}.state = ${askState.enum.queued} AND ${a}."cancelledAt" IS NULL
  AND ${a}.attempts >= ${a}."maxAttempts"
  AND CASE WHEN pg_input_is_valid(${a}."lastError", ${"jsonb"})
    THEN jsonb_path_exists(${a}."lastError"::jsonb, ${contentRejectionPath}::jsonpath)
    ELSE false END)`;

/** SQL true when an `"Ask"` row counts toward Stuck: unknown, or out of attempts and not settled. */
export const askStuckSql = (a: SQL): SQL => sql`(${a}."cancelledAt" IS NULL
  AND NOT ${settledWithoutAnswerSql(a)}
  AND (${a}.state = ${askState.enum.unknown}
    OR (${a}.state = ${askState.enum.queued} AND ${a}.attempts >= ${a}."maxAttempts"
      AND NOT ${askRejectedSql(a)})))`;

const terminalMarker = "AskProducerSettled";

export const settledWithoutAnswerSql = (a: SQL): SQL =>
  sql`coalesce(${a}."lastError" LIKE ${`{"settlement":"${terminalMarker}",%`}, false)`;

export const settledWithoutAnswer = (lastError: string | null): boolean =>
  lastError?.startsWith(`{"settlement":"${terminalMarker}",`) ?? false;

/** Keep the previously recorded cause chain readable by record diagnostics. */
export const terminalAskError = (error: string): string =>
  error.startsWith('{"causes":')
    ? `{"settlement":"${terminalMarker}",${error.slice(1)}`
    : JSON.stringify({
        settlement: terminalMarker,
        causes: [{ name: "Error", message: error }],
      });

/**
 * Classification uses a Run's mailbox authority. Prefer any active requester
 * to a paused one so shared Asks continue for a Run that still needs them.
 * Keep the lookup on the current Ask's waiter index during runner startup.
 */
export type AskRunOwner = "running" | "retained_mail";

export const askRunCanProduce = (alias: string, mode: SQL) => {
  const run = sql.identifier(alias);
  return sql`(${run}."retiredAt" IS NULL AND ${notDeleted(alias)}
    AND (${run}.status = ${"running"} OR (${mode} = ${"retained_mail"}
      AND ${run}.status = ${"paused"} AND ${run}.purpose = ${"mail_discovery"}
      AND ${run}."failureCode" IN (${MAIL_DISCOVERY_ADMISSION_WAIT}, ${HISTORICAL_MAIL_IMPORT_OFF}))))`;
};

function hasRequestingRun(a: SQL, condition: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM "AskScope" waiter JOIN "Run" run ON run.id = waiter."runId"
    WHERE waiter."askId" = ${a}.id AND waiter."cancelledAt" IS NULL
      AND run."retiredAt" IS NULL AND ${notDeleted("run")}
      AND ${condition}
    OFFSET 0
  )`;
}

export const hasEligibleAskRun = (a: SQL, mode: SQL) =>
  hasRequestingRun(a, askRunCanProduce("run", mode));

const hasPausedAskRun = (a: SQL) =>
  hasRequestingRun(
    a,
    sql`run.status IN (${"paused"}, ${"paused_auth"}, ${"paused_offline"})`,
  );

export const askRunPaused = (a: SQL, mode: SQL) =>
  sql`(${hasPausedAskRun(a)} AND NOT ${hasEligibleAskRun(a, mode)})`;

export const askRunFinished = (a: SQL) =>
  sql`(NOT ${hasPausedAskRun(a)} AND NOT ${hasEligibleAskRun(a, sql`${"running"}`)})`;

export type AskRecoveryPolicy = {
  /** The producer borrows its live Run's authority until the Run ends. */
  readonly runOwner?: AskRunOwner;
  /** A producer-authorized automatic retry is the final attempt. */
  readonly stopAfterAutomaticRetry?: boolean;
};

export const askRecoveryPolicies = (
  kinds: Iterable<AskRecoveryPolicy & { feature: string }>,
) => {
  const declarations = [...kinds];
  return {
    known: declarations.map((kind) => kind.feature),
    runOwned: declarations
      .filter((kind) => kind.runOwner)
      .map((kind) => kind.feature),
    retainedMail: declarations
      .filter((kind) => kind.runOwner === "retained_mail")
      .map((kind) => kind.feature),
    finalRetry: declarations
      .filter((kind) => kind.stopAfterAutomaticRetry)
      .map((kind) => kind.feature),
  };
};

export type AskRecoveryPolicies = ReturnType<typeof askRecoveryPolicies>;

export const askFeatureIn = (a: SQL, features: readonly string[]) =>
  sql`${a}.feature = ANY(${textArrayParam(features)})`;

export const askRunOwnerMode = (a: SQL, policies: AskRecoveryPolicies) =>
  sql`CASE WHEN ${askFeatureIn(a, policies.retainedMail)} THEN ${"retained_mail"} ELSE ${"running"} END`;

export const askAutomaticRetryRecorded = (a: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM "Decision" d
    WHERE d.subject = 'ask:' || ${a}."inputHash" AND d.slot = 'outcome'
      AND d."actorKind" = ${"system"} AND d.kind = ${"set"} AND d.value = '"retry"'::jsonb)`;

/** includes-deleted: retiring the original cohort cannot authorize a paid call. */
export const cohortAskFunding = (
  askId: SQL,
  requester: SQL = sql`NULL::uuid`,
) => sql`EXISTS (
  SELECT FROM "Run" r WHERE r.purpose = ${"agent_work"} AND r.id IN (
    SELECT ${requester}
    UNION ALL
    SELECT s."runId" FROM "AskScope" s WHERE s."askId" = ${askId} AND s."runId" IS NOT NULL
  )
)`;

const ownerEnded = (a: SQL, policies: AskRecoveryPolicies) => sql`
  (${askFeatureIn(a, policies.runOwned)} AND ${askRunFinished(a)}
    AND (${a}.state <> ${askState.enum.queued} OR EXISTS (
      SELECT 1 FROM "AskScope" waiter WHERE waiter."askId" = ${a}.id AND waiter."runId" IS NOT NULL
    )))`;

export const finalAskRetry = (a: SQL, policies: AskRecoveryPolicies) => sql`
  (${askFeatureIn(a, policies.finalRetry)} AND NOT ${cohortAskFunding(sql`${a}.id`)} AND ${askAutomaticRetryRecorded(a)}
    AND (${a}.state IN (${askState.enum.sent}, ${askState.enum.unknown}) OR ${a}.attempts >= ${a}."maxAttempts"))`;

const liveWaiter = (a: SQL) => sql`EXISTS (
  SELECT 1 FROM "AskScope" s WHERE s."askId" = ${a}.id AND s."cancelledAt" IS NULL
)`;

/** The recovery queue checks retained answers and settles orphaned attempts without sending. */
export const terminalAskRecovery = (
  a: SQL,
  policies: AskRecoveryPolicies,
) => sql`
  NOT ${a}.hosted AND ${askFeatureIn(a, policies.known)}
  AND ${openAskWorkWhere(sql`${a}.state`, sql`${a}."cancelledAt"`)}
  AND ${a}."waitCause" IS DISTINCT FROM ${"stopped"}
  AND NOT ${settledWithoutAnswerSql(a)} AND NOT ${askRejectedSql(a)}
  AND NOT (${a}.executor IS NOT NULL AND ${a}."claimToken" IS NOT NULL AND ${liveWaiter(a)})
  AND (${ownerEnded(a, policies)} OR ${finalAskRetry(a, policies)}
    OR (NOT ${liveWaiter(a)} AND (
      (${a}.state = ${askState.enum.unknown} AND ${a}."includedRoute" IS NULL)
      OR (${a}.state = ${askState.enum.queued} AND ${a}.attempts >= ${a}."maxAttempts"))))`;

export const terminalAskRecoveryAt = (
  a: SQL,
  at = sql`now()::timestamp`,
) => sql`greatest(
  coalesce(${a}."claimDeadline", ${at}),
  CASE WHEN ${a}."waitCause" = ${"in_flight"} THEN ${a}."availableAt" ELSE ${at} END
)`;
