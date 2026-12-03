import { AsyncLocalStorage } from "node:async_hooks";

import { entitySchema } from "@cubby/schemas/entity";
import { runEntityId } from "@cubby/schemas/identifiers";
import {
  ASK_BATCH_FIELD,
  type KernelGap,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
/** Owed and settled Ask gaps, including the batch authorization for a paid retry. */
import { sql, type SQL } from "drizzle-orm";

import { formatCurrency } from "~/lib/number-format";
import { roundTo } from "~/lib/round-to";
import { aiBudgetWindow } from "~/server/ai/budget-window";
import { AUTOMATIC_PAID_RETRY_LIMIT_CENTS } from "~/server/ai/funding";
import { pricedCohort } from "~/server/ai/policy/priced-cohort";
import type { CohortRetryQuote } from "~/server/ai/priced-cohort";
import type { Database } from "~/server/db/database";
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
  cohortAskFunding,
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

import { hashCanonical } from "./keys";
import type { KernelRegistry } from "./registry";
import { noCostAskRoute, ASK, RECORD_WAITER } from "./vocab";

export const ASK_OUTCOME_FIELD = "outcome";
export const askOutcomes = ["retry", "abandoned"] as const;
export type AskOutcome = (typeof askOutcomes)[number];

const retryPrices = new AsyncLocalStorage<{
  historical: Map<string, Promise<number | null>>;
  ceilings: Map<string, Promise<number | null>>;
}>();

/** Admission and publication re-read their candidates against one set of quotes. */
export function withAskRetryPrices<T>(work: () => Promise<T>): Promise<T> {
  return retryPrices.getStore()
    ? work()
    : retryPrices.run({ historical: new Map(), ceilings: new Map() }, work);
}

async function pricesForRetries(
  db: RepositoryQueryInput,
  features: readonly string[],
) {
  const prices =
    retryPrices.getStore()?.historical ??
    new Map<string, Promise<number | null>>();
  const missing = features.filter((feature) => !prices.has(feature));
  if (missing.length) {
    // Match the feature/date index ordering. The time-only index scans the
    // whole ledger when a rare feature has fewer than 25 priced samples.
    const queried = repositoryQueries(db)
      .execute<{
        feature: string;
        price: number | null;
      }>(sql`
      SELECT wanted.feature, (
        SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY recent."standardCost")
        FROM (
          SELECT u."standardCost" FROM "AiUsage" u
          WHERE u.feature = wanted.feature AND u."standardCost" > 0
          ORDER BY u."createdAt" DESC NULLS LAST LIMIT 25
        ) recent
      ) AS price FROM unnest(${textArrayParam(missing)}) wanted(feature)`)
      .then(
        ({ rows }) =>
          new Map(rows.map(({ feature, price }) => [feature, price])),
      );
    for (const feature of missing)
      prices.set(
        feature,
        queried.then((results) => results.get(feature) ?? null),
      );
  }
  return new Map(
    await Promise.all(
      features.map(
        async (feature) => [feature, await prices.get(feature)] as const,
      ),
    ),
  );
}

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
  since,
  until: null,
  actions,
  inputHash: ask.inputHash,
  askState: askGapState(ask),
});

/** An unanswered Ask that needs intervention. A priced paid batch is offered separately. */
export function askBlockedGap(
  ask: AskCondition,
  label: string,
  since: string | null = null,
  includedRetry = false,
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
        ...(includedRetry ? [action(ask.inputHash, "retry", "Ask again")] : []),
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
  includedRetry = false,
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
  return answerGap(
    ask,
    `${label}, which was given up`,
    since,
    ask.state !== "unknown" || includedRetry
      ? [action(ask.inputHash, "retry", "Ask again")]
      : [],
  );
}

/** Resolve the pricing family from the retained input, independently of its funding pin. */
const retryUsageFeature = (
  registry: KernelRegistry,
  row: { feature: string; input: unknown },
) => {
  const declaration = registry.asks.get(row.feature);
  const input = declaration?.input.safeParse(row.input);
  if (!input?.success || !declaration) return null;
  return declaration.retryUsageFeature
    ? declaration.retryUsageFeature(input.data)
    : row.feature;
};

export async function unknownAskRetry(db: Database, inputHash: string) {
  const result = await repositoryQueries(db).execute<{
    includedRoute: string | null;
  }>(sql`
    SELECT "includedRoute" FROM "Ask"
    WHERE "inputHash" = ${inputHash} AND state = ${ASK.unknown}
  `);
  const [row] = result.rows;
  if (!row) return null;
  return noCostAskRoute(row.includedRoute) !== null
    ? "included"
    : "priced_batch";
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

export async function cohortRetryCeiling(
  registry: KernelRegistry,
  row: { feature: string; inputHash: string; input: unknown },
  recheckOnly = false,
) {
  const stored = retryPrices.getStore()?.ceilings;
  const known = stored?.get(row.inputHash);
  if (known) return known;
  if (recheckOnly) return null;
  const kind = registry.asks.get(row.feature);
  const input = kind?.input.safeParse(row.input);
  if (!input?.success || !kind?.retryMaximumUsd) return null;
  const maximum = kind.retryMaximumUsd(input.data);
  stored?.set(row.inputHash, maximum);
  return maximum;
}

/**
 * The active Asks behind each quoted batch. An authoritative recheck already
 * holds the write gate and retains the funding lock until admission commits.
 */
export async function readAskRetryWork(
  db: RepositoryQueryInput,
  registry: KernelRegistry,
  memberPartyId: string | null | undefined,
  recheckOnly = false,
  gatedFundingTx?: Database,
) {
  const recovery = askRecoveryPolicies(registry.asks.values());
  const rows = await repositoryQueries(db).execute<{
    feature: string;
    inputHash: string;
    input: unknown;
    includedRoute: string | null;
    since: string;
    entity: string;
    shortcode: string;
    entityId: string;
    billingOwner: string | null;
    automaticallyRetried: boolean;
    cohortOwned: boolean;
    owner: string | null;
    cohortBasis: string | null;
    retryRevision: string | null;
  }>(sql`
    SELECT a.feature, a."inputHash", a.input->'input' AS input, a."includedRoute",
      ${isoText(sql`coalesce(a."sentAt", a."createdAt")`)} AS since,
      target.kind AS entity, target.shortcode, target.id AS "entityId",
      CASE target.kind
        WHEN ${entitySchema.enum.email} THEN
          (SELECT m."ledgerPartyId" FROM "Email" m WHERE m.id = target.id AND ${notDeleted("m")})
        WHEN ${entitySchema.enum.run} THEN
          (SELECT r."ledgerPartyId" FROM "Run" r WHERE r.id = target.id AND ${notDeleted("r")})
      END AS "billingOwner",
      ${cohortAskFunding(sql`a.id`)} AS "cohortOwned", funding.owner, funding.basis AS "cohortBasis",
      (${askAutomaticRetryRecorded(sql`a`)} OR EXISTS (
        SELECT FROM "Decision" proof WHERE proof.subject='ask:' || a."inputHash"
          AND proof.slot='pricedRetrySend' AND proof."actorKind"=${"system"}
      ) OR EXISTS (
        SELECT FROM "Decision" d WHERE d.subject = 'priced-cohort:' || funding.basis
          AND d.channel=${"assignment"} AND d.slot='automaticSpendReservation' AND d."actorKind"=${"system"}
      )) AS "automaticallyRetried"
    , (SELECT d.id::text FROM "Decision" d WHERE d.subject='ask:' || a."inputHash"
      AND d.slot='pricedRetrySend' AND d."actorKind"=${"system"} ORDER BY d.at DESC,d.id DESC LIMIT 1) AS "retryRevision"
    FROM (
      SELECT * FROM "Ask" a
      WHERE ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
        AND ${askStuckSql(sql`a`)}
        AND (a.feature <> ${PURCHASE_AGENT_TURN_FEATURE} OR NOT ${hostedTurnRetiringSql(sql`a.id`)})
        AND NOT (${askFeatureIn(sql`a`, recovery.runOwned)} AND (${askRunPaused(sql`a`, askRunOwnerMode(sql`a`, recovery))} OR ${askRunFinished(sql`a`)}))
        AND NOT (${terminalAskRecovery(sql`a`, recovery)} AND ${terminalAskRecoveryAt(sql`a`)} <= now())
        AND NOT coalesce(a."claimDeadline" > now(), false)
      OFFSET 0
    ) a
    CROSS JOIN LATERAL (
      SELECT CASE WHEN count(DISTINCT r.id) = 1 THEN min(r.id::text) END AS owner,
        CASE WHEN count(DISTINCT r.id) = 1 THEN min(c."inputFingerprint") END AS basis
      FROM "AskScope" s JOIN "Run" r ON r.id=s."runId"
      JOIN "RunOperation" c ON c."runId"=r.id AND c."operationId"='cohort'
      WHERE s."askId"=a.id AND s."cancelledAt" IS NULL AND r.purpose=${"agent_work"}
        AND r.status=${"running"} AND r."retiredAt" IS NULL AND ${notDeleted("r")}
    ) funding
    CROSS JOIN LATERAL (${askRetryTarget(sql`a.id`, memberPartyId)}) target
    ORDER BY since, a."inputHash"`);
  const candidates = rows.rows.map((row) => {
    const declaration = registry.asks.get(row.feature);
    const included = noCostAskRoute(row.includedRoute) !== null;
    return {
      ...row,
      label: declaration?.label ?? row.feature,
      included,
      priceFeature: included ? null : retryUsageFeature(registry, row),
    };
  });
  const features = [
    ...new Set(
      candidates.flatMap(({ priceFeature, cohortOwned }) =>
        priceFeature && !cohortOwned ? [priceFeature] : [],
      ),
    ),
  ];
  const metered = await pricesForRetries(db, features);
  const grouped = new Map<
    string,
    {
      price: number;
      shares: CohortRetryQuote["shares"];
      rows: [(typeof candidates)[number], ...typeof candidates];
    }
  >();
  const other = [];
  for (const row of candidates) {
    const feature = row.priceFeature;
    const maximum =
      row.cohortOwned && row.owner && !row.included
        ? pricedCohort(await cohortRetryCeiling(registry, row, recheckOnly))
        : null;
    const micros =
      maximum?.kind && maximum.kind !== "unknown" ? maximum.micros : null;
    const price = row.cohortOwned
      ? micros === null
        ? null
        : micros / 1_000_000
      : feature
        ? metered.get(feature)
        : null;
    if (!feature || price === null || price === undefined) {
      const needsPrice = !row.included;
      other.push({
        entityId: row.entityId,
        inputHashes: [row.inputHash],
        targets: [{ hash: row.inputHash, id: row.entityId }],
        entity: row.entity,
        shortcode: row.shortcode,
        firstGap: needsPrice
          ? row.cohortOwned && !row.owner
            ? "An executable cohort that owns this question"
            : `A retry price for ${row.label}`
          : `${row.label}: the request was sent and its outcome is unknown`,
        since: row.since,
        reconciler: row.feature,
        gapKind: "answer" as const,
        workClass: needsPrice
          ? ("evidence_wait" as const)
          : ("agent_work" as const),
        holdKind: null,
      });
      continue;
    }
    const group = JSON.stringify(
      row.cohortOwned
        ? [row.cohortBasis, row.automaticallyRetried]
        : [row.billingOwner, row.feature, feature, row.automaticallyRetried],
    );
    const batch = grouped.get(group);
    const share = micros === null ? [] : [{ hash: row.inputHash, micros }];
    if (batch) {
      batch.rows.push(row);
      batch.shares.push(...share);
      if (row.cohortOwned) batch.price += price;
    } else grouped.set(group, { price, shares: share, rows: [row] });
  }
  const batches = await Promise.all(
    [...grouped].map(async ([group, batch]) => {
      const [first] = batch.rows;
      const inputHashes = batch.rows.map((row) => row.inputHash).sort();
      const cents = Math.ceil(
        roundTo(
          batch.price * (first.cohortOwned ? 1 : inputHashes.length) * 100,
          8,
        ),
      );
      const dollars = formatCurrency(cents / 100);
      const basis = await hashCanonical(
        first.cohortOwned
          ? [
              group,
              batch.shares.slice().sort((a, b) => a.hash.localeCompare(b.hash)),
              batch.rows
                .map((row) => [row.inputHash, row.retryRevision])
                .sort(),
            ]
          : [group, inputHashes, cents],
      );
      const cohort: CohortRetryQuote | null =
        first.owner && first.cohortBasis
          ? {
              owner: runEntityId.parse(first.owner),
              fundingBasis: first.cohortBasis,
              memberBasis: basis,
              maximumUsd: batch.price,
              shares: batch.shares,
            }
          : null;
      const priceLabel = first.cohortOwned
        ? `up to ${dollars}`
        : `estimated ${dollars}`;
      const action = (value: AskOutcome, label: string): KernelGapAction => ({
        channel: "assignment",
        kind: "set",
        subject: `ask-batch:${basis}`,
        field: ASK_BATCH_FIELD,
        value,
        label,
      });
      return {
        inputHashes,
        targets: batch.rows.map((row) => ({
          hash: row.inputHash,
          id: row.entityId,
        })),
        cents,
        basis,
        cohort,
        entityId: first.entityId,
        automaticallyRetried: batch.rows.some(
          (row) => row.automaticallyRetried,
        ),
        item: {
          entity: first.entity,
          shortcode: first.shortcode,
          firstGap: first.cohortOwned
            ? `Retry ${inputHashes.length} cohort questions (${priceLabel})`
            : `Retry ${inputHashes.length} requests for ${first.label} (${priceLabel})`,
          since: first.since,
          reconciler: first.feature,
          gapKind: "answer" as const,
          workClass: "member_hold" as const,
          holdKind: "paid_spend" as const,
          actions: [
            action("retry", `Retry batch (${priceLabel})`),
            action("abandoned", "Give up on batch"),
          ] satisfies [KernelGapAction, ...KernelGapAction[]],
        },
      };
    }),
  );
  let automaticReserved = 0;
  if (batches.some(({ cohort }) => cohort)) {
    const { lockClassificationFunding, readClassificationFunding } =
      await import("~/server/domains/run/repo/paid-send");
    if (gatedFundingTx) await lockClassificationFunding(gatedFundingTx);
    automaticReserved = (
      await readClassificationFunding(db, aiBudgetWindow().start.toISOString())
    ).automaticMicros;
  }
  const cohortNeedsMember = (cohort: CohortRetryQuote) =>
    automaticReserved +
      cohort.shares.reduce((sum, share) => sum + share.micros, 0) >=
    1_000_000;
  const paid = batches.filter(({ cents, cohort, automaticallyRetried }) =>
    cohort
      ? cohortNeedsMember(cohort) || automaticallyRetried
      : cents >= AUTOMATIC_PAID_RETRY_LIMIT_CENTS,
  );
  const automatic = batches.filter(
    ({ cents, cohort, automaticallyRetried }) =>
      !automaticallyRetried &&
      (cohort
        ? !cohortNeedsMember(cohort)
        : cents < AUTOMATIC_PAID_RETRY_LIMIT_CENTS),
  );
  for (const {
    cents,
    automaticallyRetried,
    cohort,
    item,
    entityId,
    inputHashes,
    targets,
  } of batches)
    if (
      cohort
        ? !automaticallyRetried && !cohortNeedsMember(cohort)
        : cents < AUTOMATIC_PAID_RETRY_LIMIT_CENTS
    ) {
      const { actions: _actions, ...row } = item;
      other.push({
        ...row,
        entityId,
        inputHashes,
        targets,
        firstGap: automaticallyRetried
          ? "A provider outcome after the automatic paid retry"
          : "Funding for the automatic retry batch",
        workClass: "evidence_wait" as const,
        holdKind: null,
      });
    }
  const unpricedCohortHashes = recheckOnly
    ? candidates.flatMap((row) =>
        row.cohortOwned &&
        row.owner &&
        !row.included &&
        !retryPrices.getStore()?.ceilings.has(row.inputHash)
          ? [row.inputHash]
          : [],
      )
    : [];
  return { paid, automatic, other, unpricedCohortHashes };
}
