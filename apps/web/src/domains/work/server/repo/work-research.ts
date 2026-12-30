import {
  productRepairKind,
  purchaseRepairMode,
} from "@cubby/schemas/browser-repair";
import { scoredEntities } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { runShortcode } from "@cubby/schemas/identifiers";
import {
  CAPTURE_PRODUCT_KIND,
  captureStopCode,
  captureStopExplanation,
  productCaptureResult,
} from "@cubby/schemas/product-capture-research";
import { productResearchRefusal } from "@cubby/schemas/purchase-agent-services";
import {
  runPurpose,
  runStatus,
  runStatusLabel,
} from "@cubby/schemas/run-fields";
import {
  workResearchOutput,
  type WorkResearchInput,
  type WorkResearchOutput,
  type WorkResearchRow,
} from "@cubby/schemas/work-queue";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { readAcceptedProductListingEvidence } from "~/domains/product/server/repo/public-product-listing-bindings";
import { publicProductListingUrl } from "~/domains/product/server/repo/public-product-listing-source";
import { eligiblePublicResearchProducts } from "~/domains/product/server/repo/unattended-product-research";
import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import {
  canShowResearchScore,
  researchHistoryRecords,
} from "~/domains/work/server/repo/quality-work";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  browserAgentCommand,
  entityIdentity,
  product,
  run,
  runOperation,
} from "~/server/db/schema";
import { loadPageDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  readResearchPageWith,
  type WorkQueueComposition,
} from "~/server/generic/work-queue/repo/work-queue";

const {
  product_enrichment,
  purchase_repair,
  purchase_validation,
  mail_search,
  member_session,
} = runPurpose.enum;
const { completed } = runStatus.enum;
const productEntity = entitySchema.enum.product;
const publicKind = productRepairKind.exclude(["purchase_repair"]);
const activeStatuses = runStatus.extract([
  "running",
  "paused",
  "paused_auth",
  "paused_offline",
  "needs_review",
]);
const attemptOwner = (member: CaptureMember) =>
  and(
    eq(run.actorUserId, member.userId),
    eq(run.ledgerPartyId, member.ledgerPartyId),
    notDeleted(run),
  );
const productAttempt = sql`(${run.purpose} = ${product_enrichment} AND ${run.input}->>'kind' = ${CAPTURE_PRODUCT_KIND}
      OR ${run.purpose} = ${purchase_repair} AND ${run.input}->>'kind' = ANY(${textArrayParam(publicKind.options)})
        AND ${run.input}->>'publicResearch' = 'true')`;

const observedCommandBlock = (member: CaptureMember, runId: SQL, visit: SQL) =>
  sql`${browserAgentCommand.runId} = ${runId}
    AND ${browserAgentCommand.userId} = ${member.userId}
    AND ${browserAgentCommand.ledgerPartyId} = ${member.ledgerPartyId}
    AND ${browserAgentCommand.id}::text = ${visit}
    AND ${browserAgentCommand.errorCode} = ANY(${textArrayParam(captureStopCode.options)})`;

function blockedProductsFor(member: CaptureMember, entity?: string) {
  if (entity && entity !== productEntity)
    return sql`SELECT NULL::text WHERE false`;
  return sql`SELECT ${product.shortcode} FROM (
    SELECT DISTINCT ON (${run.input}->>'productId') ${run.id}, ${run.input}, ${run.status}, ${run.purpose}
    FROM ${run} WHERE ${attemptOwner(member)} AND ${productAttempt}
    ORDER BY ${run.input}->>'productId', ${run.updatedAt} DESC, ${run.id} DESC
  ) latest JOIN ${product} ON ${product.id}::text = latest.input->>'productId'
  WHERE latest.purpose = ${product_enrichment} AND latest.status = ${completed}
    AND latest.input->>'resumeRequestedAt' IS NULL
    AND latest.input->>'resumeDismissed' IS DISTINCT FROM 'true'
    AND (latest.input->>'result' = ANY(${textArrayParam([
      productCaptureResult.enum.sign_in,
      productCaptureResult.enum.challenge,
    ])}) OR EXISTS (
      SELECT FROM ${browserAgentCommand}
      WHERE ${observedCommandBlock(member, sql`latest.id`, sql`latest.input->'visit'->>'id'`)}
    ))`;
}

// A generic session only counts where a retained research operation names
// the record. An unrelated update or membership in a session is insufficient.
const targetEvidence = sql`${runOperation.state} = ${completed} AND (
  ${run.purpose} = ${member_session} AND (
    ${runOperation.kind} = 'target_outcome' OR
    (${runOperation.kind} = 'member_session_evidence' AND
      ${runOperation.operationId} ~ '^(field-research|research-wait|research-exception|research-duplicate):')
  ) OR ${run.purpose} IN (${purchase_validation}, ${mail_search}) AND ${runOperation.kind} = 'target_outcome'
  OR ${run.purpose} = ${purchase_repair} AND ${run.input}->>'mode' = ${purchaseRepairMode.enum.investigate}
    AND ${runOperation.kind} = 'target_outcome')`;

function researchHistory(member: CaptureMember, entity?: string) {
  const products =
    entity && entity !== "product"
      ? sql``
      : sql`
      UNION ALL
      SELECT ${productEntity}, ${product.id}, ${run.updatedAt}
      FROM ${run} JOIN ${product} ON ${product.id}::text = ${run.input}->>'productId'
      WHERE ${attemptOwner(member)} AND ${productAttempt}
        AND ${run.status} <> ALL(${textArrayParam(activeStatuses.options)})`;
  return sql`WITH research_targets AS MATERIALIZED (
      SELECT entity, "entityId", max(at) AS last_attempt FROM (
        SELECT ${runOperation.targetEntityKind} AS entity, ${runOperation.targetEntityId} AS "entityId",
          ${runOperation.updatedAt} AS at FROM ${runOperation}
        JOIN ${run} ON ${run.id} = ${runOperation.runId}
        WHERE ${attemptOwner(member)} AND ${targetEvidence}
          AND ${runOperation.targetEntityId} IS NOT NULL
          AND ${runOperation.result}->'target'->>'state' = ${completed}
          ${entity ? sql`AND ${runOperation.targetEntityKind} = ${entity}` : sql``}
        ${products}
      ) attempts GROUP BY entity, "entityId"
    ) SELECT * FROM (${researchHistoryRecords(member.ledgerPartyId, entity)}) visible`;
}

const captureReasons = {
  verified: "Cubby verified the exact product.",
  unresolved: "Cubby could not verify the exact product.",
  sign_in: "The store requires sign-in.",
  challenge: "The store is showing a security check.",
  identity: "Cubby could not confirm the store account or item.",
  timeout: "The browser did not return evidence in time.",
  stale_source: "The receipt or product changed during research.",
} satisfies Record<z.output<typeof productCaptureResult>, string>;
const memberBlockers = new Set([
  ...captureStopCode.options,
  "sign_in",
  "challenge",
]);

const publicReasons = {
  no_exact_identifier: "There is no exact product identifier to check.",
  no_safe_search_terms: "The catalog facts do not support a public search.",
  already_attempted: "Cubby already checked this evidence.",
  call_conflict: "Another request conflicted with this attempt.",
  no_cited_source: "The search did not cite a source.",
  funding_unavailable: "Public research funding is unavailable.",
  source_unverified: "Cubby could not verify the source or exact variant.",
  stale_target: "The record changed during research.",
} satisfies Record<z.output<typeof productResearchRefusal>, string>;

const attemptRow = z.object({
  recordCode: z.string(),
  runId: runShortcode,
  status: runStatus,
  at: z.union([z.date(), z.string()]),
  captureResult: productCaptureResult.nullable(),
  publicResult: z.string().nullable(),
  verifiedSource: z.string().nullable(),
  commandError: captureStopCode.nullable(),
  resumeQueued: z.boolean(),
});

async function researchActivity(
  db: Database,
  member: CaptureMember,
  records: readonly { id: string; entity: string }[],
) {
  const attempts = new Map<string, WorkResearchRow["attempts"]>();
  const evidence = new Map<string, WorkResearchRow["evidence"]>();
  const queued = new Set<string>();
  if (!records.length) return { attempts, evidence, queued };
  const codes = records
    .filter(({ entity }) => entity === "product")
    .map(({ id }) => id);
  const rows = await repositoryQueries(db).execute(
    sql`
    WITH page AS MATERIALIZED (
      SELECT id, shortcode, kind FROM ${entityIdentity}
      WHERE ${entityIdentity.shortcode} = ANY(${textArrayParam(records.map(({ id }) => id))})
        AND ${notDeleted(entityIdentity)}
    ), target_runs AS (
      SELECT page.id AS "recordId", page.shortcode AS "recordCode", ${run.id} AS "runId"
      FROM ${run} JOIN page ON page.kind = ${productEntity}
        AND ${run.input}->>'productId' = page.id::text
      WHERE ${attemptOwner(member)} AND ${productAttempt}
      UNION
      SELECT page.id, page.shortcode, ${run.id}
      FROM page JOIN ${runOperation} ON ${runOperation.targetEntityId} = page.id
        AND ${runOperation.targetEntityKind} = page.kind
      JOIN ${run} ON ${run.id} = ${runOperation.runId}
      WHERE ${attemptOwner(member)} AND ${targetEvidence}
    ), ranked AS (
      SELECT target_runs.*, row_number() OVER (
        PARTITION BY "recordId" ORDER BY ${run.updatedAt} DESC, ${run.id} DESC
      ) AS position
      FROM target_runs JOIN ${run} ON ${run.id} = target_runs."runId"
    )
    SELECT ranked."recordCode",
      r.shortcode AS "runId", r.status, r."updatedAt" AT TIME ZONE 'UTC' AS at,
      CASE WHEN r.purpose = ${product_enrichment} THEN r.input->>'result' END AS "captureResult",
      command."errorCode" AS "commandError",
      r.purpose = ${product_enrichment} AND r.input->>'resumeRequestedAt' IS NOT NULL
        AND r.input->>'resumeDismissed' IS DISTINCT FROM 'true' AS "resumeQueued",
      CASE WHEN o.result->'result'->>'status' = ${"verified"}
        THEN o.result->'result'->>'sourceUrl' END AS "verifiedSource",
      coalesce(o.result->'result'->>'reason', o.result->'result'->>'status') AS "publicResult"
    FROM ranked JOIN ${run} r ON r.id = ranked."runId"
    LEFT JOIN LATERAL (
      SELECT ${runOperation.result} AS result FROM ${runOperation}
      WHERE ${runOperation.runId} = r.id AND ${runOperation.state} = ${completed}
        AND ${runOperation.kind} IN (${publicKind.enum.public_product_research}, 'public_product_research_reuse')
        AND ${runOperation.result}->>'generation' = r."dispatchEventId"::text
        AND ${runOperation.result}->>'productId' = ranked."recordId"::text
      ORDER BY ${runOperation.completedAt} DESC, ${runOperation.id} DESC LIMIT 1
    ) o ON true
    LEFT JOIN LATERAL (
      SELECT ${browserAgentCommand.errorCode} AS "errorCode" FROM ${browserAgentCommand}
      WHERE ${observedCommandBlock(member, sql`r.id`, sql`r.input->'visit'->>'id'`)}
    ) command ON true
    WHERE ranked.position <= 9
    ORDER BY r."updatedAt" DESC, r.id DESC
  `,
    "objects",
  );
  const targets = codes.length
    ? await repositoryQueries(db)
        .select({ id: product.id, code: product.shortcode })
        .from(product)
        .where(
          and(
            notDeleted(product),
            sql`${product.shortcode} = ANY(${textArrayParam(codes)})`,
          ),
        )
    : [];
  const listings = await readAcceptedProductListingEvidence(
    db,
    member,
    targets.map(({ id }) => id),
  );
  for (const { id, code } of targets) {
    const urls = new Set(
      (listings[id] ?? []).flatMap(({ url }) => (url ? [url] : [])),
    );
    evidence.set(
      code,
      [...urls]
        .flatMap((url) => {
          const address = URL.parse(url);
          return address?.protocol === "https:"
            ? [
                {
                  label: "Accepted receipt listing",
                  host: address.hostname,
                  url,
                },
              ]
            : [];
        })
        .slice(0, 8),
    );
  }
  for (const row of rows) {
    const parsed = attemptRow.safeParse(row).data;
    if (!parsed) continue;
    const {
      recordCode,
      runId,
      status,
      at,
      captureResult,
      publicResult,
      verifiedSource,
      commandError,
      resumeQueued,
    } = parsed;
    const date = new Date(at);
    if (!Number.isFinite(date.getTime())) continue;
    const refusal = productResearchRefusal.safeParse(publicResult).data;
    const reason = commandError
      ? {
          message: captureStopExplanation[commandError],
          code: commandError,
        }
      : captureResult
        ? { message: captureReasons[captureResult], code: captureResult }
        : refusal
          ? { message: publicReasons[refusal], code: refusal }
          : publicResult === "verified"
            ? {
                message: "Cubby verified public product evidence.",
                code: "verified",
              }
            : { message: runStatusLabel(status), code: status };
    const history = attempts.get(recordCode) ?? [];
    const publicSource =
      verifiedSource && publicProductListingUrl(verifiedSource);
    if (publicSource && publicSource.protocol === "https:") {
      const links = evidence.get(recordCode) ?? [];
      if (
        links.length < 8 &&
        !links.some(({ url }) => url === publicSource.href)
      ) {
        links.push({
          label: "Verified public listing",
          host: publicSource.hostname,
          url: publicSource.href,
        });
        evidence.set(recordCode, links);
      }
    }
    if (history.length === 0 && resumeQueued) queued.add(recordCode);
    history.push({ runId, status, at: date.toISOString(), reason });
    attempts.set(recordCode, history);
  }
  return { attempts, evidence, queued };
}

async function visibleScores(
  db: Database,
  records: readonly { entity: WorkResearchRow["entity"]; id: string }[],
) {
  const score = new Map<string, number | null>();
  const groups = scoredEntities.filter(
    (entity) =>
      canShowResearchScore(entity) &&
      records.some((item) => item.entity === entity),
  );
  await mapConcurrently(groups, 2, async (entity) => {
    const ids = await resolveLiveShortcodes(
      db,
      records.filter((item) => item.entity === entity).map(({ id }) => id),
      entity,
    );
    const qualities = await loadPageDataQualities(db, entity, [
      ...ids.values(),
    ]);
    for (const [code, id] of ids)
      score.set(code, qualities.get(id)?.score ?? null);
  });
  return score;
}

type ActionAvailability = Pick<WorkResearchRow, "actions" | "handoff">;
export type AvailabilityReader = (
  db: Database,
  member: CaptureMember,
  runs: WorkResearchRow["attempts"][number]["runId"][],
) => Promise<ReadonlyMap<string, ActionAvailability>>;

function automaticState(
  entity: WorkResearchRow["entity"],
  status: WorkResearchRow["status"],
  operationalWaiting: boolean,
  eligible: boolean,
): WorkResearchRow["automatic"] {
  if (status === "running") return "in_progress";
  if (status === "needs_member") return "member";
  if (status === "waiting" && (operationalWaiting || entity !== "product"))
    return "waiting";
  if (eligible) return "eligible";
  return status !== "resolved" && entity === "product"
    ? "unassessed"
    : "unavailable";
}

function researchState(
  item: Pick<WorkResearchRow, "entity" | "gaps">,
  latest: WorkResearchRow["attempts"][number] | undefined,
  action: ActionAvailability | undefined,
  resolved: boolean,
  publicEligible: boolean,
  resumeQueued: boolean,
): Pick<
  WorkResearchRow,
  "status" | "automatic" | "reason" | "moreCount" | "nextStep"
> {
  const [gap] = item.gaps;
  const running = latest?.status === "running";
  const blocker =
    !resolved &&
    !running &&
    latest?.reason &&
    memberBlockers.has(latest.reason.code)
      ? latest.reason
      : null;
  const handoffPending = !!action?.handoff && action.actions.length === 0;
  const needsMember =
    !handoffPending &&
    !resumeQueued &&
    (!!action?.actions.length || gap?.executor === "human");
  const operationalWaiting =
    handoffPending ||
    resumeQueued ||
    !!blocker ||
    (latest !== undefined &&
      activeStatuses.safeParse(latest.status).success &&
      !running);
  const waiting =
    operationalWaiting || (!publicEligible && gap?.executor === "external");
  const status: WorkResearchRow["status"] = resolved
    ? "resolved"
    : needsMember
      ? "needs_member"
      : running
        ? "running"
        : waiting
          ? "waiting"
          : "open";
  const nextStep = resolved
    ? "Review the research attempt."
    : (action?.actions[0]?.label ??
      (running
        ? "Cubby is checking the available evidence."
        : handoffPending
          ? "Continue on the connected Chrome device and wait for fresh evidence."
          : resumeQueued
            ? "Cubby is waiting for the browser to resume research."
            : blocker
              ? "Review the attempt for the browser obstacle."
              : waiting
                ? "Wait for evidence or a decision."
                : publicEligible
                  ? "Cubby can check public evidence when research is scheduled."
                  : "Review the open checks on the record."));
  return {
    status,
    automatic: automaticState(
      item.entity,
      status,
      operationalWaiting,
      publicEligible || (status === "open" && gap?.executor === "automatic"),
    ),
    reason: (resolved ? null : (blocker ?? gap ?? latest?.reason)) ?? {
      message: "No open checks in your view.",
      code: "resolved",
    },
    moreCount: Math.max(item.gaps.length - (blocker ? 0 : 1), 0),
    nextStep,
  };
}

export async function readWorkResearchWith(
  db: Database,
  member: CaptureMember,
  input: WorkResearchInput,
  composition: WorkQueueComposition,
  readActions: AvailabilityReader,
): Promise<WorkResearchOutput> {
  const page = await readResearchPageWith(
    db,
    composition,
    member.ledgerPartyId,
    input,
    researchHistory(member, input.entity),
    blockedProductsFor(member, input.entity),
  );
  const displayedProducts =
    input.view === "open"
      ? page.items
          .filter(({ entity }) => entity === "product")
          .map(({ id }) => id)
      : [];
  const [scores, activity, publicCandidates] = await Promise.all([
    visibleScores(db, page.items),
    researchActivity(db, member, page.items),
    displayedProducts.length
      ? resolveLiveShortcodes(db, displayedProducts, "product").then((ids) =>
          eligiblePublicResearchProducts(db, member, [...ids.values()]),
        )
      : new Set<string>(),
  ]);
  const currentRuns = [...activity.attempts.values()].flatMap(([latest]) =>
    latest ? [latest.runId] : [],
  );
  const available =
    input.view === "open" && currentRuns.length
      ? await readActions(db, member, currentRuns)
      : new Map<string, ActionAvailability>();
  return workResearchOutput.parse({
    totalCount: page.totalCount,
    items: page.items.map((item): WorkResearchRow => {
      const attempts = activity.attempts.get(item.id) ?? [];
      const [latest] = attempts;
      const action = latest ? available.get(latest.runId) : undefined;
      return {
        ...item,
        ...researchState(
          item,
          latest,
          action,
          input.view === "history",
          publicCandidates.has(item.id),
          activity.queued.has(item.id),
        ),
        id: workResearchOutput.shape.items.element.shape.id.parse(item.id),
        score: scores.get(item.id) ?? null,
        attempts: attempts.slice(0, 8),
        ...(attempts.length > 8 && { moreAttempts: true }),
        evidence: activity.evidence.get(item.id) ?? [],
        handoff: action?.handoff ?? null,
        actions: action?.actions ?? [],
      };
    }),
  });
}
