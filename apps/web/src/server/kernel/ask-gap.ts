import { entitySchema } from "@cubby/schemas/entity";
import type { KernelGap, KernelGapAction } from "@cubby/schemas/kernel/stage";
/** Owed and settled Ask gaps, including the batch authorization for a paid retry. */
import { sql, type SQL } from "drizzle-orm";

import { formatCurrency } from "~/lib/number-format";
import { roundTo } from "~/lib/round-to";
import { pricedCohort } from "~/server/ai/policy/priced-cohort";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { openAskWorkWhere } from "~/server/db/kernel-schema";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  askStuckSql,
  storedContentRejection,
} from "~/server/kernel/ask-rejection";
import { isoText } from "~/server/kernel/sql-time";

import { hashCanonical } from "./keys";
import type { KernelRegistry } from "./registry";
import { noCostAskRoute, ASK, RECORD_WAITER } from "./vocab";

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
  if (ask.cancelled || askRejection(ask) !== null) return null;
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

export const ASK_BATCH_FIELD = "askRetryBatch";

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

/** The active Asks behind each quoted batch. No request or payment is sent on read. */
export async function readAskRetryWork(
  db: RepositoryQueryInput,
  registry: KernelRegistry,
  memberPartyId: string | null | undefined,
) {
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
    cohort: string | null;
    distinctCohorts: number;
    automaticallyRetried: boolean;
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
      funding.cohort, funding.n AS "distinctCohorts",
      (EXISTS (SELECT FROM "Decision" spent WHERE spent.subject = 'priced-cohort:' || funding.cohort AND spent.slot = 'automaticSpendReservation'
        AND spent."actorKind" = ${"system"}) OR EXISTS (SELECT FROM "Decision" d
        WHERE d.subject = 'ask:' || a."inputHash" AND d.slot = ${ASK_OUTCOME_FIELD}
          AND d."actorKind" = ${"system"} AND d.kind = ${"set"} AND d.value = '"retry"'::jsonb))
        AS "automaticallyRetried"
    FROM (
      SELECT * FROM "Ask" a
      WHERE ${openAskWorkWhere(sql`a.state`, sql`a."cancelledAt"`)}
        AND ${askStuckSql(sql`a`)}
        AND NOT coalesce(a."claimDeadline" > now(), false)
      OFFSET 0
    ) a
    CROSS JOIN LATERAL (
      SELECT min(key) AS cohort, count(DISTINCT key)::int AS n FROM (
        SELECT coalesce(c."inputFingerprint", 'run:' || r.id::text) AS key
        FROM "AskScope" s JOIN "Run" r ON r.id = s."runId"
        LEFT JOIN "RunOperation" c ON c."runId" = r.id AND c."operationId" = 'cohort'
        WHERE s."askId" = a.id AND s."cancelledAt" IS NULL
          AND r.purpose IN (${"agent_work"}, ${"photo_inventory"}, ${"mail_import"}, ${"member_session"})
      ) owners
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
  const grouped = new Map<
    string,
    {
      price: number;
      allocations: { hash: string; micros: number }[];
      rows: [(typeof candidates)[number], ...typeof candidates];
    }
  >();
  const other = [];
  for (const row of candidates) {
    if (row.distinctCohorts > 1) {
      other.push({
        entityId: row.entityId,
        inputHashes: [row.inputHash],
        targets: [{ hash: row.inputHash, id: row.entityId }],
        entity: row.entity,
        shortcode: row.shortcode,
        firstGap: "A single funding cohort for this shared request",
        since: row.since,
        reconciler: row.feature,
        gapKind: "answer" as const,
        workClass: "evidence_wait" as const,
        holdKind: null,
      });
      continue;
    }
    const feature = row.priceFeature;
    const producer = registry.asks.get(row.feature);
    const saved = producer?.input.safeParse(row.input);
    const price =
      saved?.success && producer?.retryMaximumUsd
        ? await producer.retryMaximumUsd(saved.data)
        : null;
    const ceiling = pricedCohort(price);
    if (!feature || ceiling.kind === "unknown") {
      const needsPrice = !row.included;
      other.push({
        entityId: row.entityId,
        inputHashes: [row.inputHash],
        targets: [{ hash: row.inputHash, id: row.entityId }],
        entity: row.entity,
        shortcode: row.shortcode,
        firstGap: needsPrice
          ? `A retry price for ${row.label}`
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
    const group = JSON.stringify([
      row.billingOwner,
      row.cohort,
      row.feature,
      feature,
      row.automaticallyRetried,
    ]);
    const batch = grouped.get(group);
    const allocation = { hash: row.inputHash, micros: ceiling.micros };
    if (batch) {
      batch.rows.push(row);
      batch.allocations.push(allocation);
      batch.price += ceiling.micros / 1_000_000;
    } else
      grouped.set(group, {
        price: ceiling.micros / 1_000_000,
        allocations: [allocation],
        rows: [row],
      });
  }
  const batches = await Promise.all(
    [...grouped].map(async ([group, batch]) => {
      const [first] = batch.rows;
      const inputHashes = batch.rows.map((row) => row.inputHash).sort();
      const cents = Math.ceil(roundTo(batch.price * 100, 8));
      const dollars = formatCurrency(cents / 100);
      const price = pricedCohort(batch.price);
      const basis = await hashCanonical([group, inputHashes, price]);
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
        price,
        maximumUsd: batch.price,
        allocations: batch.allocations,
        fundingBasis: first.cohort ?? basis,
        basis,
        entityId: first.entityId,
        automaticallyRetried: batch.rows.some(
          (row) => row.automaticallyRetried,
        ),
        item: {
          entity: first.entity,
          shortcode: first.shortcode,
          firstGap: `Retry ${inputHashes.length} requests for ${first.label} (up to ${dollars})`,
          since: first.since,
          reconciler: first.feature,
          gapKind: "answer" as const,
          workClass: "member_hold" as const,
          holdKind: "paid_spend" as const,
          actions: [
            action("retry", `Retry batch (up to ${dollars})`),
            action("abandoned", "Give up on batch"),
          ] satisfies [KernelGapAction, ...KernelGapAction[]],
        },
      };
    }),
  );
  const paid = batches.filter(({ price }) => price.kind === "member");
  const automatic = batches.filter(
    ({ price, automaticallyRetried }) =>
      price.kind === "automatic" && !automaticallyRetried,
  );
  for (const {
    price,
    automaticallyRetried,
    item,
    entityId,
    inputHashes,
    targets,
  } of batches)
    if (price.kind === "automatic") {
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
  return { paid, automatic, other };
}
