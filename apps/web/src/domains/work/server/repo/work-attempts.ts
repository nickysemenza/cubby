import {
  browserEvidenceRefusal,
  browserTrackingRefreshIntervalMs,
  browserTrackingStatus,
} from "@cubby/schemas/browser-evidence";
import {
  browserCommandStatus,
  productRepairKind,
} from "@cubby/schemas/browser-repair";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { runShortcode } from "@cubby/schemas/identifiers";
import {
  CAPTURE_PRODUCT_KIND,
  captureStopCode,
  captureStopExplanation,
  productCaptureResult,
} from "@cubby/schemas/product-capture-research";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { shipmentStatusLabel } from "@cubby/schemas/shipment-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  WORK_ATTEMPTS_LIMIT,
  type WorkAttemptsOutput,
} from "@cubby/schemas/work-attempts";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { receiptUndoneSql } from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import {
  PURCHASE_REPAIR_PICK,
  type PurchaseRepairResource,
} from "~/domains/retailer-capture/server/repo/purchase-repair-priority";
import {
  memberOwnsPurchase,
  ownedByReceipt,
} from "~/domains/retailer-capture/server/repo/purchase-scope";
import {
  BROWSER_AWAY,
  waitingForChromeFor,
} from "~/domains/retailer-capture/server/repo/repair-retry";
import {
  explainWholeFoodsProductCaptureAuthority,
  type WholeFoodsAmazonHoldReason,
} from "~/domains/retailer-capture/server/repo/whole-foods-amazon";
import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product, purchase, shipment } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

const pickSteps = {
  order: "Read order",
  search: "Search order history",
  receipt: "Read receipt",
} as const;
const recordedPickReason = z.enum([
  "Moved up among older purchases. A spare turn was available.",
  "A spare turn was available for an older purchase.",
  "The member moved this purchase up.",
  "Ranked by time waiting, purchase recency and value.",
]);
const savedState = z.enum(["itemized", "order", "undone"]);
const productCaptureWarning = z.enum([
  "The Amazon order page shows Amazon Fresh rather than Whole Foods Market.",
  "The Amazon order page did not prove Whole Foods Market as the seller.",
  "The order line shows a substitution; Cubby held listing attribution.",
  "The ordered options disagree with the accepted receipt.",
  "The order did not link this item to one listing.",
  "The linked Amazon listing ASIN disagrees with the accepted receipt.",
]);

const rowSchema = z.object({
  runId: runShortcode,
  status: runStatus,
  trigger: runTrigger,
  at: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  purpose: z.string(),
  kind: z.string().nullable(),
  pickStep: z.enum(["order", "search", "receipt"]).nullable().catch(null),
  pickReason: recordedPickReason.nullable().catch(null),
  browserPicked: z.boolean(),
  incidental: z.boolean(),
  command: browserCommandStatus.nullable(),
  error: z.string().nullable(),
  hasWarning: z.boolean(),
  result: z.string().nullable(),
  refusal: z.string().nullable(),
  leaseUntil: z.iso.datetime().nullable().catch(null),
  retryAfter: z.iso.datetime().nullable().catch(null),
  resumeQueued: z.boolean(),
  visit: z
    .enum(["login_proof", "history", "order", "listing"])
    .nullable()
    .catch(null),
  saved: savedState.nullable(),
  targetOutcome: z.string().nullable(),
  targetWarning: productCaptureWarning.nullable().catch(null),
});

const chromeLabels = {
  pending: "Chrome is waiting to read the page.",
  claimed: "Chrome is reading the page.",
  completed: "Chrome read the page.",
  failed: "Chrome could not read the page.",
  expired: "Chrome did not return evidence in time.",
  cancelled: "The Chrome read was cancelled.",
} as const;
const savedLabels = {
  itemized: "Items saved to this order.",
  order: "Order page verified and saved.",
  undone: "The saved change was undone.",
} as const;
const productOutcomes = {
  verified: "Exact product verified.",
  unresolved: "Chrome could not verify the exact product.",
  sign_in: "The store requires sign-in.",
  challenge: "The store is showing a security check.",
  identity: "Chrome could not confirm the store account or item.",
  timeout: "Chrome did not return evidence in time.",
  stale_source: "The receipt or product changed during research.",
} satisfies Record<z.output<typeof productCaptureResult>, string>;
const captureSteps = {
  login_proof: "Verify the store account",
  history: "Search store order history",
  order: "Read order for product evidence",
  listing: "Read store product listing",
} as const;
const carrierOutcomes = {
  permission: "Chrome needs permission to read the carrier site.",
  identity: "The page did not identify this parcel.",
  redirect: "The carrier redirected Chrome to another site.",
  challenge: "The carrier site asked Chrome for a security check.",
  unavailable: "The carrier page did not yield a verified status.",
  timeout: "Chrome did not return evidence in time.",
  scope_changed: "The tracking evidence changed before it could be saved.",
} satisfies Record<
  z.output<typeof browserEvidenceRefusal> | "scope_changed",
  string
>;
const targetOutcomes = z.enum([
  "verified",
  "partially_verified",
  "imported",
  "updated",
  "skipped",
  "unresolved",
  "not_imported",
]);
const targetLabels = {
  verified: "Evidence verified.",
  partially_verified: "Some facts verified. Exact variant remains open.",
  imported: "Evidence imported.",
  updated: "Record updated.",
  skipped: "The Run skipped this record.",
  unresolved: "The Run left this record unresolved.",
  not_imported: "The Run did not import this record.",
} satisfies Record<z.output<typeof targetOutcomes>, string>;

const missingWholeFoodsProof = {
  missing_amazon_storefront:
    "A live Amazon storefront linked to Whole Foods Market",
  ambiguous_amazon_storefront: "One linked Amazon storefront",
  missing_amazon_account: "A linked Amazon account for this member",
  ambiguous_amazon_account: "One Amazon account that placed this order",
  other_member_purchase_account: "A purchase account visible to this member",
  missing_order_number: "A verified order number",
  seller_conflict: "Whole Foods Market confirmed as the seller",
  missing_seller_proof: "Whole Foods Market confirmed as the seller",
  missing_amazon_storefront_proof:
    "A verified Amazon order observation or saved order page",
} satisfies Record<WholeFoodsAmazonHoldReason, string>;

async function readWholeFoodsProof(
  db: Database,
  member: CaptureMember,
  productCode: string,
) {
  const id = await resolveLiveShortcode(db, productCode, "product");
  if (!id) return [];
  const lines = await explainWholeFoodsProductCaptureAuthority(db, member, id);
  const explanations = new Map<
    string,
    NonNullable<WorkAttemptsOutput["wholeFoods"]>[number]
  >();
  for (const { decision } of lines) {
    if (decision.kind === "held") {
      explanations.set(decision.reason, {
        status: "held",
        message: decision.message,
        missingProof: missingWholeFoodsProof[decision.reason],
      });
    } else if (decision.kind === "authorized") {
      explanations.set(decision.proof, {
        status: "authorized",
        message:
          decision.proof === "amazon_observation"
            ? "Amazon order evidence confirms Whole Foods Market as the seller. Chrome still checks the account and exact product."
            : "A verified Amazon order link is available. Chrome still checks the account, seller and exact product.",
        missingProof: null,
      });
    }
  }
  return [...explanations.values()];
}

type AttemptEntity = "purchase" | "product" | "shipment";

function visibleRecord(
  entity: AttemptEntity,
  code: string,
  member: CaptureMember,
) {
  switch (entity) {
    case "purchase":
      return sql`SELECT ${purchase.id} AS id FROM ${purchase}
        WHERE ${purchase.shortcode} = ${code} AND ${notDeleted(purchase)} AND ${ownedByReceipt(member)}`;
    case "shipment":
      return sql`SELECT ${shipment.id} AS id FROM ${shipment}
        JOIN ${purchase} ON ${purchase.id} = ${shipment.purchaseId}
        WHERE ${shipment.shortcode} = ${code} AND ${notDeleted(shipment)}
          AND ${notDeleted(purchase)} AND ${memberOwnsPurchase(member)}`;
    case "product":
      return sql`SELECT ${product.id} AS id FROM ${product}
        WHERE ${product.shortcode} = ${code} AND ${notDeleted(product)}`;
  }
}

function directAttempt(entity: AttemptEntity, code: string) {
  switch (entity) {
    case "purchase":
      return sql`r.purpose = ${runPurpose.enum.purchase_repair} AND (
        r.input->>'purchaseId' = subject.id::text
        OR r.input->'targets' @> ${JSON.stringify([{ purchaseShortcode: code }])}::jsonb
        OR pick.result->'outcome'->>'id' = ${code} OR pick.incidental)`;
    case "shipment":
      return sql`r.purpose = ${runPurpose.enum.background} AND r.input->>'kind' = 'browser_evidence'
        AND r.input->'approval'->>'kind' = 'carrier_tracking'
        AND r.input->'approval'->>'shipment' = ${code}`;
    case "product":
      return sql`r.purpose IN (${runPurpose.enum.product_enrichment}, ${runPurpose.enum.purchase_repair})
        AND r.input->>'productId' = subject.id::text`;
  }
}

const savedOutcome = sql`SELECT saved FROM (
  SELECT d.at, CASE WHEN ${receiptUndoneSql(sql`recent."recordId"`, sql`d.value->>'receiptRef'`)}
    THEN ${sqlEnumConstant(savedState, "undone")} ELSE ${sqlEnumConstant(savedState, "itemized")} END AS saved
  FROM "Decision" d
  WHERE d.channel = ${decisionChannel.enum.assignment} AND d.kind = ${decisionKind.enum.set}
    AND d.subject = 'purchaseItemization:' || recent."recordId"::text AND d.slot = 'itemization'
    AND d.value->>'runId' = recent.id::text
  UNION ALL
  SELECT d.at, CASE WHEN d.kind = ${decisionKind.enum.none}
    THEN ${sqlEnumConstant(savedState, "undone")} ELSE ${sqlEnumConstant(savedState, "order")} END
  FROM "DecisionCurrentState" d
  WHERE d.channel = ${decisionChannel.enum.assignment} AND d."subjectType" = 'repairWrite'
    AND d."subjectKey" = recent.id::text AND d.value->>'kind' = 'save_order_page'
    AND d.value->>'purchaseId' = recent."recordId"::text
) writes ORDER BY at DESC LIMIT 1`;

type AttemptRow = z.output<typeof rowSchema>;
type AttemptDetails = Pick<
  WorkAttemptsOutput["items"][number],
  "step" | "chrome" | "why" | "outcome" | "next" | "nextAt"
>;

function commandDetails(row: AttemptRow) {
  const stop = captureStopCode.safeParse(row.error).data;
  return {
    chrome: stop
      ? captureStopExplanation[stop]
      : row.error === BROWSER_AWAY
        ? "Chrome was away."
        : row.command
          ? chromeLabels[row.command]
          : null,
    next:
      row.command === "claimed"
        ? "Waiting for the browser result."
        : row.resumeQueued || row.command === "pending"
          ? "Continues when an authorized Chrome connection is available."
          : row.status === "needs_review"
            ? "Waiting for a member decision."
            : null,
  };
}

function carrierDetails(row: AttemptRow): AttemptDetails {
  const tracking = browserTrackingStatus.safeParse(row.result).data;
  const refusal = browserEvidenceRefusal
    .or(z.literal("scope_changed"))
    .safeParse(row.refusal).data;
  const waiting = row.status === "paused_offline";
  const refresh = tracking ? browserTrackingRefreshIntervalMs(tracking) : null;
  const nextAt =
    row.retryAfter ??
    (refresh && row.endedAt
      ? new Date(Date.parse(row.endedAt) + refresh).toISOString()
      : null);

  return {
    step: "Check carrier tracking",
    why: "Scheduled to verify the parcel’s carrier status.",
    chrome: tracking
      ? "Chrome returned carrier evidence."
      : row.leaseUntil
        ? "Chrome picked up the carrier check."
        : waiting
          ? "Waiting for Chrome to check the carrier."
          : null,
    outcome: tracking
      ? `Carrier verified · ${shipmentStatusLabel(tracking)}`
      : refusal
        ? carrierOutcomes[refusal]
        : null,
    nextAt,
    next: nextCarrierTrigger({
      tracking,
      refusal,
      nextAt,
      waiting,
      leased: Boolean(row.leaseUntil),
    }),
  };
}

const nextCarrierProof = {
  permission: "Chrome needs permission for the carrier site.",
  challenge: "Clear the carrier site’s security check in Chrome.",
  scope_changed: "Another check needs current tracking evidence.",
  timeout: "Chrome can retry after the carrier cooldown.",
  unavailable: "Chrome can retry after the carrier cooldown.",
  redirect: "Chrome can retry after the carrier cooldown.",
  identity: null,
} satisfies Record<keyof typeof carrierOutcomes, string | null>;

function nextCarrierTrigger({
  tracking,
  refusal,
  nextAt,
  waiting,
  leased,
}: {
  tracking?: z.output<typeof browserTrackingStatus>;
  refusal?: keyof typeof carrierOutcomes;
  nextAt: string | null;
  waiting: boolean;
  leased: boolean;
}) {
  if (tracking === "delivered")
    return "Carrier checks stop after verified delivery.";
  if (nextAt)
    return "Earliest repeat check for this tracking evidence. Chrome must be available.";
  if (refusal) return nextCarrierProof[refusal];
  if (leased) return "Waiting for the browser result.";
  return waiting
    ? "Continues when an authorized Chrome connection is available."
    : null;
}

const nextStoreProof = {
  sign_in: "Sign in to the store in Chrome.",
  challenge: "Clear the store’s security check in Chrome.",
  verified: null,
  unresolved: null,
  identity: null,
  timeout: null,
  stale_source: null,
} satisfies Record<keyof typeof productOutcomes, string | null>;

function captureDetails(row: AttemptRow): AttemptDetails {
  const command = commandDetails(row);
  const result = productCaptureResult.safeParse(row.result).data;
  const partial = row.targetOutcome === "partially_verified";
  return {
    step: row.visit ? captureSteps[row.visit] : "Check product on store site",
    chrome: command.chrome ?? "This step uses Chrome.",
    why:
      row.trigger === "manual"
        ? "Requested by a member."
        : "Scheduled to verify the product against a store page.",
    outcome:
      row.targetWarning ??
      (partial
        ? targetLabels.partially_verified
        : result
          ? productOutcomes[result]
          : terminalOutcome(row)),
    next: command.next ?? (result ? nextStoreProof[result] : null),
    nextAt: null,
  };
}

function terminalOutcome(row: AttemptRow) {
  const target = targetOutcomes.safeParse(row.targetOutcome).data;
  if (row.saved) return savedLabels[row.saved];
  if (
    row.kind === productRepairKind.enum.public_product_research &&
    row.result === "verified"
  )
    return "Public product evidence verified.";
  if (target) return targetLabels[target];
  if (row.status !== "completed") return null;
  return row.hasWarning || row.error
    ? "Completed with a warning."
    : "No outcome recorded for this step.";
}

function attemptStep(entity: AttemptEntity, row: AttemptRow) {
  if (row.pickStep) return pickSteps[row.pickStep];
  if (row.kind === productRepairKind.enum.public_product_research)
    return "Research product on the web";
  if (entity === "product") return "Review product";
  return row.purpose === runPurpose.enum.purchase_repair
    ? "Review order"
    : "Review evidence";
}

function attemptDetails(
  entity: AttemptEntity,
  row: AttemptRow,
): AttemptDetails {
  if (entity === "shipment" && row.kind === "browser_evidence")
    return carrierDetails(row);
  if (entity === "product" && row.kind === CAPTURE_PRODUCT_KIND)
    return captureDetails(row);
  const command = commandDetails(row);
  return {
    step: attemptStep(entity, row),
    chrome:
      command.chrome ?? (row.browserPicked ? "This step uses Chrome." : null),
    why: row.incidental
      ? "A different order justified this shared store visit."
      : (row.pickReason ??
        (row.trigger === "manual" ? "Requested by a member." : null)),
    outcome: terminalOutcome(row),
    next: command.next,
    nextAt: null,
  };
}

export async function readWorkAttempts(
  db: Database,
  member: CaptureMember,
  id: string,
): Promise<WorkAttemptsOutput> {
  const code = parseShortcode(id);
  if (
    !code ||
    (code.type !== "purchase" &&
      code.type !== "shipment" &&
      code.type !== "product")
  )
    return { items: [], more: false };
  const { type: entity, shortcode } = code;
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    WITH subject AS MATERIALIZED (${visibleRecord(entity, shortcode, member)}),
    target AS MATERIALIZED (
      SELECT DISTINCT ON (o."runId") o."runId", o.result->'target'->>'outcome' AS outcome,
        o.result->'target'->>'warning' AS warning
      FROM subject JOIN "RunOperation" o ON o."targetEntityId" = subject.id
      WHERE o.kind = 'target_outcome' AND o.state = ${sqlEnumConstant(runStatus, runStatus.enum.completed)} AND o."targetEntityKind" = ${entity}
      ORDER BY o."runId", o."completedAt" DESC NULLS LAST, o.id DESC
    ),
    recent AS MATERIALIZED (
      SELECT r.id, r.shortcode, r.status, r.trigger, r."updatedAt", r."endedAt", r.purpose,
        r.status = ANY(${textArrayParam([...ACTIVE_RUN_STATUSES, "needs_review"])}) AS active,
        r."failureCode" IS NOT NULL OR r."dispatchError" IS NOT NULL AS "hasWarning",
        r."dispatchEventId", r.input, subject.id AS "recordId",
        pick.incidental, pick.result->>'step' AS "pickStep",
        coalesce(pick.result->>'resource' = ${"browser" satisfies PurchaseRepairResource}, false) AS "browserPicked",
        CASE WHEN NOT pick.incidental THEN pick.result->>'reason' END AS "pickReason",
        target.outcome AS "targetOutcome", target.warning AS "targetWarning"
      FROM subject JOIN "Run" r ON r."ledgerPartyId" = ${member.ledgerPartyId}
      LEFT JOIN LATERAL (
        SELECT result, coalesce(result->'incidental' @> ${JSON.stringify([{ id: shortcode }])}::jsonb, false) AS incidental
        FROM "RunOperation"
        WHERE "runId" = r.id AND "operationId" = ${PURCHASE_REPAIR_PICK}
          AND kind = ${PURCHASE_REPAIR_PICK} AND state = ${runStatus.enum.completed}
      ) pick ON ${entity === "purchase"}
      LEFT JOIN target ON target."runId" = r.id
      WHERE ${notDeleted("r")} AND r."actorUserId" = ${member.userId}
        AND ${workRunVisibleTo(sql`r`, member.userId)}
        AND ((${directAttempt(entity, shortcode)}) OR target."runId" IS NOT NULL)
      ORDER BY active DESC, r."updatedAt" DESC, r.id DESC
      LIMIT ${WORK_ATTEMPTS_LIMIT + 1}
    )
    SELECT recent.shortcode AS "runId", recent.status, recent.trigger, recent.purpose,
      ${isoTimestampSql(sql`recent."updatedAt"`)} AS at,
      ${isoTimestampSql(sql`recent."endedAt"`)} AS "endedAt",
      recent.input->>'kind' AS kind, recent."pickStep", recent."pickReason",
      coalesce(recent.incidental, false) AS incidental, recent."hasWarning", recent."browserPicked",
      coalesce(recent.input#>>'{result,status}',
        CASE WHEN jsonb_typeof(recent.input->'result') = 'string' THEN recent.input->>'result' END,
        web.status) AS result,
      recent.input#>>'{visit,kind}' AS visit,
      recent.input#>>'{result,reason}' AS refusal, recent.input->>'leaseUntil' AS "leaseUntil",
      recent.input->>'retryAfter' AS "retryAfter",
      recent.input->>'resumeRequestedAt' IS NOT NULL
        AND recent.input->>'resumeDismissed' IS DISTINCT FROM 'true' AS "resumeQueued",
      cmd.status AS command, cmd."errorCode" AS error, write.saved, recent."targetOutcome", recent."targetWarning"
    FROM recent
    LEFT JOIN LATERAL (
      SELECT status, "errorCode" FROM "BrowserAgentCommand"
      WHERE "runId" = recent.id AND "ledgerPartyId" = ${member.ledgerPartyId} AND "userId" = ${member.userId}
      ORDER BY "createdAt" DESC, id DESC LIMIT 1
    ) cmd ON true
    LEFT JOIN LATERAL (
      SELECT result#>>'{result,status}' AS status FROM "RunOperation"
      WHERE "runId" = recent.id AND state = ${runStatus.enum.completed}
        AND kind IN (${productRepairKind.enum.public_product_research}, 'public_product_research_reuse')
        AND result->>'productId' = recent."recordId"::text
        AND result->>'generation' = recent."dispatchEventId"::text
      ORDER BY "completedAt" DESC NULLS LAST, id DESC LIMIT 1
    ) web ON ${entity === "product"}
    LEFT JOIN LATERAL (${savedOutcome}) write ON ${entity === "purchase"}
    ORDER BY recent.active DESC, recent."updatedAt" DESC, recent.id DESC
  `);
  const attempts = rows
    .slice(0, WORK_ATTEMPTS_LIMIT)
    .map((row) => rowSchema.parse(row));
  const latest = attempts[0];
  const waiting =
    entity === "purchase" && latest?.error === BROWSER_AWAY
      ? await readChromeWait(db, member, shortcode, latest.runId)
      : null;
  const seenSteps = new Set<string>();
  const wholeFoods =
    entity === "product"
      ? await readWholeFoodsProof(db, member, shortcode)
      : [];
  return {
    items: attempts.map((row) => {
      const details = attemptDetails(entity, row);
      const showNext = !seenSteps.has(details.step);
      seenSteps.add(details.step);
      return {
        runId: row.runId,
        status: row.status,
        at: row.at,
        ...details,
        next: showNext
          ? row === latest && waiting
            ? waiting
            : details.next
          : null,
        nextAt: showNext ? details.nextAt : null,
      };
    }),
    more: rows.length > WORK_ATTEMPTS_LIMIT,
    ...(wholeFoods.length > 0 ? { wholeFoods } : {}),
  };
}

async function readChromeWait(
  db: Database,
  member: CaptureMember,
  code: string,
  runCode: string,
) {
  // The retry policy expects the exact target's UUID. Recheck both scopes first.
  const target = await repositoryQueries(db).execute<{
    id: typeof purchase.$inferSelect.id;
  }>(sql`
    SELECT subject.id FROM (${visibleRecord("purchase", code, member)}) subject
    JOIN "Run" r ON r.shortcode = ${runCode} AND ${notDeleted("r")}
      AND r."actorUserId" = ${member.userId} AND r."ledgerPartyId" = ${member.ledgerPartyId}
      AND ${workRunVisibleTo(sql`r`, member.userId)}
  `);
  const [record] = target.rows;
  if (!record) return null;
  const result = await repositoryQueries(db).execute<{ reason: string }>(sql`
    SELECT waiting.reason FROM ${waitingForChromeFor(record.id)} waiting
    JOIN "Run" r ON r.id = waiting."lastRun" AND r.shortcode = ${runCode}
  `);
  return result.rows[0]?.reason.trim() ?? null;
}
