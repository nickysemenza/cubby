import type { ActorContext } from "@cubby/schemas/context";
import { dataCheck, type ScoredEntity } from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity-core";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  type DecisionActorKind,
} from "@cubby/schemas/field-provenance";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  CARRIER_TRACKING_CHECK,
  WORK_PRIORITY_BOOST_REASON,
  supportsWorkPriority,
  workOutcomeKey,
  workPriority,
  workPriorityInput,
  workPriorityMode,
  workPriorityOutput,
  type WorkOutcome,
  type WorkPriority,
  type WorkPriorityInput,
  type WorkPriorityMode,
  type WorkPriorityOutput,
} from "@cubby/schemas/work-priority";
import { and, eq, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import { openRepairAsk } from "~/domains/retailer-capture/server/repo/repair-ask-open";
import type { Database } from "~/server/db";
import { browserRepairProposal } from "~/server/db/browser-companion-schema";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  dataExceptionRecord,
  decision,
  decisionCurrentState,
  entityLink,
  expense,
  needsYouQuestion,
  qualitySnapshot,
  run,
  shipment,
  shipmentObservation,
} from "~/server/db/schema";
import { needsYouQuestionStatus } from "~/server/db/tables/needs-you";
import { createAppError } from "~/server/errors/app-error";
import { waitingQualitySql } from "~/server/generic/data-quality/repo/exception-reasons";

const WORK_PRIORITY_CHANNEL = decisionChannel.enum.assignment;
const WORK_PRIORITY_FIELD = "workPriority";
const WORK_PRIORITY_SUBJECT_PREFIX = "workPriority:";
const INHERITED_REVISION_PREFIX = "inherited:";
const INHERITABLE_PURCHASE_CHECK = dataCheck.enum.purchase_itemization;

const priorityActionReasons = {
  boost: WORK_PRIORITY_BOOST_REASON,
  undo: "Undo priority change",
  dismiss: "Dismiss priority change",
} satisfies Record<WorkPriorityInput["intent"], string>;

const storedValue = z.object({
  v: z.literal(1),
  id: z.string().min(1),
  check: z.string().min(1),
  action: z.enum(["boost", "undo", "dismiss", "expire"]),
  reason: z.string().min(1).max(280),
  previousDecisionId: z.uuid().nullable(),
});
type StoredValue = z.infer<typeof storedValue>;

export function workPrioritySubject(memberId: LedgerPartyId): string {
  return `${WORK_PRIORITY_SUBJECT_PREFIX}${memberId}`;
}

export function workPrioritySubjectSql(memberId: SQLWrapper): SQL {
  return sql`${WORK_PRIORITY_SUBJECT_PREFIX} || ${memberId}::text`;
}

function actorFields(actor: ActorContext): {
  actorKind: DecisionActorKind;
  actorId: string | null;
} {
  if (actor.channel === "system") {
    return { actorKind: "system", actorId: actor.agentId ?? null };
  }
  return actor.agentId
    ? { actorKind: "agent", actorId: actor.agentId }
    : { actorKind: "member", actorId: actor.userId };
}

// Both the SQL ledger and the schedulers read these same current slots. A
// publication can close the check while a repair Run or member question is
// still working on that exact itemization.
const prioritySlots = sql`
  FROM ${decisionCurrentState} d
  JOIN ${entityIdentity} e
    ON e.shortcode = d.value->>'id' AND ${notDeleted("e")} AND e."mergedIntoId" IS NULL
  LEFT JOIN ${qualitySnapshot} q ON q."entityId" = e.id AND q.kind = e.kind
`;

const prioritySlot = sql`
  d."subjectType" = ${"workPriority"} AND d.channel = ${WORK_PRIORITY_CHANNEL}
  AND d.field = ${WORK_PRIORITY_FIELD} AND d.value->>'v' = '1'
  AND d.slot = (e.shortcode || ':' || (d.value->>'check'))
`;

const purchaseItemization = sql`e.kind = ${entitySchema.enum.purchase} AND d.value->>'check' = ${INHERITABLE_PURCHASE_CHECK}`;

/** Concrete purchase targets of a repair Run, including orders it found on a shared page. */
const repairTargets = sql`
  SELECT r.input->>'purchaseId' AS id
  UNION ALL
  SELECT target->>'purchaseId'
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.input->'targets') = 'array'
    THEN r.input->'targets' ELSE '[]'::jsonb END) target
  UNION ALL
  SELECT proposal."purchaseId"::text FROM ${browserRepairProposal} proposal
  WHERE proposal."runId" = r.id AND proposal."ledgerPartyId" = r."ledgerPartyId"
`;

const { gap, waived } = entityQualityCheckState.enum;
const qualityCheckOpen = sql`(
  coalesce(q.checks->>(d.value->>'check'), ${gap}) = ${gap}
  OR (q.checks->>(d.value->>'check') = ${waived} AND EXISTS (
    SELECT 1 FROM ${dataExceptionRecord} exception
    WHERE exception."entityId" = e.id AND exception."check" = d.value->>'check'
      AND ${waitingQualitySql(sql`exception`)}
  ))
  OR (${purchaseItemization} AND (
    EXISTS (
      SELECT 1 FROM ${needsYouQuestion}
      WHERE ${needsYouQuestion.status} = ${needsYouQuestionStatus.enum.open}
        AND ${openRepairAsk()}
        AND ${needsYouQuestion.primaryEntity} = ${entitySchema.enum.purchase}
        AND ${needsYouQuestion.primaryEntityId} = e.id
        AND ${needsYouQuestion.memberPartyId}::text = d."subjectKey"
    )
    OR EXISTS (
      SELECT 1 FROM ${run} r
      WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL
        AND r.purpose = ${runPurpose.enum.purchase_repair}
        AND r.status = ANY(${textArrayParam([...ACTIVE_RUN_STATUSES, "needs_review"])})
        AND r."ledgerPartyId"::text = d."subjectKey"
        AND e.id::text IN (${repairTargets})
    )
  ))
)`;

const carrierTrackingSlot = sql`e.kind = ${entitySchema.enum.shipment} AND d.value->>'check' = ${CARRIER_TRACKING_CHECK}`;
const priorityCheckOpen = sql`(CASE WHEN ${carrierTrackingSlot} THEN NOT EXISTS (
  SELECT 1 FROM ${shipmentObservation} observation
  WHERE observation."shipmentId" = e.id AND observation."supersededById" IS NULL
    AND (observation.event->>'timeBasis') IS DISTINCT FROM ${shipmentTimeBasis.enum.estimate}
    AND observation.event->>'kind' IN (
      ${shipmentEventKind.enum.delivered}, ${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned}
    )
) ELSE ${qualityCheckOpen} END)`;

function resolvedPrioritiesSql(
  memberId: LedgerPartyId,
  shortcodes?: readonly string[],
): SQL {
  const subject = workPrioritySubject(memberId);
  return sql`
    WITH exact_active AS MATERIALIZED (
      SELECT e.id, e.shortcode, e.kind, d.value->>'check' AS "check",
        d.value->>'reason' AS reason, d.at, d."decisionId"::text AS revision
      ${prioritySlots}
      WHERE d.subject = ${subject} AND ${prioritySlot} AND d.kind = ${decisionKind.enum.set}
        AND ${priorityCheckOpen}
        ${shortcodes ? sql`AND (e.shortcode = ANY(${textArrayParam(shortcodes)}) OR ${purchaseItemization})` : sql``}
    ), inherited AS (
      SELECT DISTINCT ON (child.shortcode) child.shortcode, parent.reason, parent.at,
        ${INHERITED_REVISION_PREFIX} || parent.revision AS revision
      FROM exact_active parent
      CROSS JOIN LATERAL (
        SELECT line."productId" AS id FROM ${expense} line
        WHERE line."purchaseId" = parent.id AND ${notDeleted("line")}
        UNION ALL
        SELECT link."toEntityId" FROM ${entityLink} link
        WHERE link."fromEntityId" = parent.id AND link.kind = 'purchaseProduct'
          AND link."toKind" = ${entitySchema.enum.product} AND ${notDeleted("link")}
        UNION ALL
        SELECT line.id FROM ${expense} line
        WHERE line."purchaseId" = parent.id AND ${notDeleted("line")}
        UNION ALL
        SELECT parcel.id FROM ${shipment} parcel
        WHERE parcel."purchaseId" = parent.id AND ${notDeleted("parcel")}
      ) linked
      JOIN ${entityIdentity} child ON child.id = linked.id
        AND child.kind IN (${entitySchema.enum.product}, ${entitySchema.enum.expense}, ${entitySchema.enum.shipment})
        AND ${notDeleted("child")} AND child."mergedIntoId" IS NULL
      WHERE parent.kind = ${entitySchema.enum.purchase} AND parent."check" = ${INHERITABLE_PURCHASE_CHECK}
        ${shortcodes ? sql`AND child.shortcode = ANY(${textArrayParam(shortcodes)})` : sql``}
      ORDER BY child.shortcode, parent.at DESC, parent.revision DESC
    )
    SELECT shortcode, "check", ${workPriorityMode.enum.boost}::text AS mode, reason, revision FROM exact_active
    ${shortcodes ? sql`WHERE shortcode = ANY(${textArrayParam(shortcodes)})` : sql``}
    UNION ALL
    SELECT shortcode, NULL, ${workPriorityMode.enum.boost}, reason, revision FROM inherited
    UNION ALL
    SELECT inherited.shortcode, d.value->>'check', ${"dismiss"}, NULL, NULL
    FROM inherited
    JOIN ${decisionCurrentState} d ON d.subject = ${subject} AND d.channel = ${WORK_PRIORITY_CHANNEL}
      AND d.kind = ${decisionKind.enum.release} AND d.value->>'action' = ${"dismiss"}
      AND d.value->>'id' = inherited.shortcode AND d.at >= inherited.at
  `;
}

/**
 * Exact priority modes and linked child boosts (NULL check). A rank-only
 * exact `dismiss` masks an older inherited boost for that check.
 */
export function workLedgerPrioritiesSql(memberId: LedgerPartyId): SQL {
  return sql`SELECT shortcode, "check", mode FROM (${resolvedPrioritiesSql(memberId)}) priorities`;
}

/** Lift records with a boost ahead of the candidate limit. Selectors still resolve each exact check. */
export function boostedWorkRecordIdsSql(memberId: LedgerPartyId): SQL {
  return sql`
    SELECT DISTINCT shortcode FROM (${workLedgerPrioritiesSql(memberId)}) priorities
    WHERE mode = ${workPriorityMode.enum.boost}
  `;
}

async function appendDecision(
  q: RepositoryQueryClient,
  params: {
    subject: string;
    slot: string;
    kind: "set" | "release";
    value: StoredValue;
    actorKind: DecisionActorKind;
    actorId: string | null;
  },
): Promise<{ id: string }> {
  const res = await q.execute<{ id: string }>(sql`
    INSERT INTO ${decision} (
      channel, subject, slot, field, kind, value, other, "actorKind", "actorId", at
    )
    VALUES (
      ${WORK_PRIORITY_CHANNEL},
      ${params.subject},
      ${params.slot},
      ${WORK_PRIORITY_FIELD},
      ${params.kind},
      ${JSON.stringify(params.value)}::jsonb,
      NULL,
      ${params.actorKind},
      ${params.actorId},
      GREATEST(
        clock_timestamp(),
        coalesce(
          (
            SELECT max(d.at)
            FROM ${decision} d
            WHERE d.subject = ${params.subject}
              AND d.channel = ${WORK_PRIORITY_CHANNEL}
              AND d.slot = ${params.slot}
          ),
          '-infinity'::timestamp
        ) + interval '1 millisecond'
      )
    )
    RETURNING id::text AS id
  `);
  const inserted = res.rows[0];
  if (!inserted) throw new Error("Failed to insert Work priority decision.");
  return inserted;
}

/** Read exact and inherited priorities in one query, without publishing or writing. */
export async function readWorkPriorities(
  db: Database,
  memberId: LedgerPartyId,
  outcomes: readonly WorkOutcome[],
): Promise<Map<string, WorkPriority>> {
  const result = new Map<string, WorkPriority>();
  if (!outcomes.length) return result;

  const shortcodes = [...new Set(outcomes.map(({ id }) => id))];
  const { rows } = await repositoryQueries(db).execute<{
    shortcode: string;
    check: string | null;
    mode: WorkPriorityMode | "dismiss";
    reason: string | null;
    revision: string | null;
  }>(resolvedPrioritiesSql(memberId, shortcodes));
  const exact = new Map(
    rows.flatMap((row) =>
      row.check === null
        ? []
        : [
            [
              workOutcomeKey({ id: row.shortcode, check: row.check }),
              row,
            ] as const,
          ],
    ),
  );
  const inherited = new Map(
    rows
      .filter(({ check }) => check === null)
      .map((row) => [row.shortcode, row]),
  );
  for (const outcome of outcomes) {
    const key = workOutcomeKey(outcome);
    const row = exact.get(key) ?? inherited.get(outcome.id);
    if (row && row.mode !== "dismiss") result.set(key, workPriority.parse(row));
  }
  return result;
}

/** Release verified priority slots as part of the publication or follow-up writer. */
export async function reconcilePublishedWorkPriorities(
  tx: Pick<RepositoryQueryClient, "execute">,
  kind: ScoredEntity,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await releaseVerifiedPrioritySlots(
    tx,
    sql`e.kind = ${kind} AND e.id = ANY(${uuidArrayParam(ids)})`,
  );
}

/** Carrier results are bound to one member's exact parcel before they can be retained. */
export async function verifyBrowserTrackingPriority(
  tx: Pick<RepositoryQueryClient, "execute">,
  memberId: LedgerPartyId,
  shipmentCode: string,
) {
  await releaseVerifiedPrioritySlots(
    tx,
    sql`
    ${carrierTrackingSlot} AND e.shortcode = ${shipmentCode}
    AND d.subject = ${workPrioritySubject(memberId)}
  `,
    sql`true`,
  );
}

/** Any member's carrier tracking ends when the shipment writer retains its terminal event. */
export async function reconcileShipmentTrackingPriorities(
  tx: Pick<RepositoryQueryClient, "execute">,
  shipmentIds: readonly string[],
) {
  if (!shipmentIds.length) return;
  await releaseVerifiedPrioritySlots(
    tx,
    sql`${carrierTrackingSlot} AND e.id = ANY(${uuidArrayParam(shipmentIds)})`,
  );
}

async function releaseVerifiedPrioritySlots(
  tx: Pick<RepositoryQueryClient, "execute">,
  target: SQL,
  verified = sql`NOT ${priorityCheckOpen}`,
) {
  const scope = sql`${target} AND ${prioritySlot} AND d.kind = ${decisionKind.enum.set}`;
  // Recheck after taking the same slot locks as member mutations. Lock
  // even if this writer still sees another open follow-up: the last writer
  // through the lock sees both the verification and the follow-up closure.
  const { rows: locked } = await tx.execute<{
    subject: string;
    slot: string;
  }>(sql`
    SELECT subject, slot, pg_advisory_xact_lock(lock_key)
    FROM (
      SELECT d.subject, d.slot, decision_current_state_slot_lock_key(d.subject, d.channel, d.slot) AS lock_key
      ${prioritySlots}
      WHERE ${scope}
      ORDER BY lock_key, d.subject, d.slot
    ) ordered
  `);
  if (!locked.length) return;

  await tx.execute(sql`
    INSERT INTO ${decision} (channel, subject, slot, field, kind, value, "actorKind", "actorId", at)
    SELECT d.channel, d.subject, d.slot, d.field, ${decisionKind.enum.release},
      jsonb_build_object('v', 1, 'id', e.shortcode, 'check', d.value->>'check',
        'action', 'expire', 'reason', 'Outcome check verified.', 'previousDecisionId', NULL),
      ${decisionActorKind.enum.system}, 'work-priority-lifecycle',
      greatest(clock_timestamp(), d.at + interval '1 millisecond')
    ${prioritySlots}
    JOIN jsonb_to_recordset(${JSON.stringify(locked.map(({ subject, slot }) => ({ subject, slot })))}::jsonb)
      AS locked(subject text, slot text) USING (subject, slot)
    WHERE ${scope} AND ${verified}
  `);
}

/** Recheck a repair's concrete purchases once its Run no longer holds their priority. */
export async function reconcileWorkPrioritiesAfterRepairRun(
  tx: Pick<RepositoryQueryClient, "execute">,
  runId: string,
): Promise<void> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT DISTINCT target.id FROM ${run} r
    CROSS JOIN LATERAL (${repairTargets}) target
    WHERE r.id = ${runId} AND r.purpose = ${runPurpose.enum.purchase_repair}
      AND pg_input_is_valid(target.id, 'uuid')
  `);
  await reconcilePublishedWorkPriorities(
    tx,
    "purchase",
    rows.map(({ id }) => id),
  );
}

type WorkPriorityMutationOptions = {
  verifyActiveCheck?: (outcome: WorkOutcome) => Promise<boolean>;
};

function stalePriority() {
  return createAppError(
    "RECORD_WORK_STALE",
    "Work priority changed since you read it. Refresh and try again.",
  );
}

/** Apply one member's priority control to a visible outcome check. */
export async function mutateWorkPriority(
  db: Database,
  actor: ActorContext,
  memberId: LedgerPartyId,
  rawInput: WorkPriorityInput,
  options: WorkPriorityMutationOptions = {},
): Promise<WorkPriorityOutput> {
  const input = workPriorityInput.parse(rawInput);
  if (
    input.intent === "boost" &&
    !supportsWorkPriority(parseShortcode(input.id)?.type ?? "", input.check)
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This Work check does not support priority controls.",
    );
  }
  const outcome = { id: input.id, check: input.check };
  const subject = workPrioritySubject(memberId);
  const slot = workOutcomeKey(outcome);
  const visible = options.verifyActiveCheck
    ? await options.verifyActiveCheck(outcome)
    : !!(await repositoryQueries(db).$count(
        entityIdentity,
        and(
          eq(entityIdentity.shortcode, input.id),
          isNull(entityIdentity.deletedAt),
          isNull(entityIdentity.mergedIntoId),
        ),
      ));

  return repositoryTransactionDatabase(db, async (txDb) => {
    const q = repositoryQueries(txDb);
    await q.execute(sql`
      SELECT pg_advisory_xact_lock(
        decision_current_state_slot_lock_key(${subject}, ${WORK_PRIORITY_CHANNEL}, ${slot})
      )
    `);
    const active = (await readWorkPriorities(txDb, memberId, [outcome])).get(
      slot,
    );
    if (
      !visible &&
      !(active && (input.intent === "undo" || input.intent === "dismiss"))
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This Work check is not active in your view.",
      );
    }
    if (input.revision !== (active?.revision ?? null)) throw stalePriority();
    const directDecisionId = active?.revision.startsWith(
      INHERITED_REVISION_PREFIX,
    )
      ? null
      : (active?.revision ?? null);

    let restored: StoredValue | undefined;
    if (input.intent === "undo") {
      if (!directDecisionId) throw stalePriority();
      const current = await readPriorityDecision(q, directDecisionId);
      if (!current) throw stalePriority();
      if (current.previousDecisionId) {
        restored = await readPriorityDecision(q, current.previousDecisionId);
        if (!restored) throw stalePriority();
      }
    }

    const boosted = input.intent === "boost" || !!restored;
    const reason =
      restored?.reason ?? input.reason ?? priorityActionReasons[input.intent];
    const { id } = await appendDecision(q, {
      subject,
      slot,
      kind: boosted ? "set" : "release",
      value: {
        v: 1,
        ...outcome,
        action: input.intent,
        reason,
        previousDecisionId:
          input.intent === "boost"
            ? directDecisionId
            : (restored?.previousDecisionId ?? null),
      },
      ...actorFields(actor),
    });
    if (boosted) {
      return workPriorityOutput.parse({
        priority: { mode: workPriorityMode.enum.boost, reason, revision: id },
      });
    }
    if (input.intent === "undo") {
      const priorities = await readWorkPriorities(txDb, memberId, [outcome]);
      return { priority: priorities.get(slot) ?? null };
    }
    return { priority: null };
  });
}

async function readPriorityDecision(q: RepositoryQueryClient, id: string) {
  const [row] = await q
    .select({ value: decision.value })
    .from(decision)
    .where(and(eq(decision.id, id), eq(decision.kind, decisionKind.enum.set)));
  return storedValue.safeParse(row?.value).data;
}
