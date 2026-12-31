import type { ActorContext } from "@cubby/schemas/context";
import type { EmailStructuredSignals } from "@cubby/schemas/email-fields";
import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { readEmailPurchaseAssociations } from "~/domains/email/server/repo/email-purchase-associations";
import { emailAcceptedEvidenceSql } from "~/domains/email/server/repo/email-sql";
import { loadEmailImportOutcomes } from "~/domains/email/server/repo/import-outcome";
import { householdEmailImport } from "~/domains/email/server/repo/report-email";
import { purchaseImportContract } from "~/domains/purchase-import/purchase-import.contract";
import { readMailAttemptBudget } from "~/domains/purchase-import/server/repo/mail-attempts";
import {
  trackingLinkColumns,
  trackingLinkRow,
  trackingLinkSchema as linkRow,
} from "~/domains/shipment/server/repo/report-shipment-operator";
import { shipmentContract } from "~/domains/shipment/shipment.contract";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  formatDuration,
  isoText,
  operatorRows,
  operatorRunRow,
  readRuns,
  runsHealth,
} from "~/server/generic/entity-report/repo/operator-baseline";
import type { ReportViewer } from "~/server/generic/entity-report/repo/records";

const STALE_UNSETTLED_MS = 24 * 60 * 60_000;

const emailRow = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  owned: z.boolean(),
  hasAcceptedSource: z.boolean(),
  ledgerPartyId: z.string(),
  mailboxId: z.string(),
  orderMailId: z.string().nullable(),
  messageId: z.string(),
  checksum: z.string().nullable(),
  mailKeysChecksum: z.string().nullable(),
  status: z.string(),
  classification: z.string().nullable(),
  classificationStage: z.string().nullable(),
  classificationReason: z.string().nullable(),
  structuredSignals: z.unknown().nullable(),
  trackingKeys: z
    .array(z.object({ carrier: z.string().nullable(), number: z.string() }))
    .nullable(),
  orderKeys: z.array(z.string()).nullable(),
  importAttempts: z
    .object({
      revision: z.string(),
      count: z.number(),
      transient: z.number().optional(),
    })
    .nullable(),
  contentCleared: z.boolean(),
  runId: z.string().nullable(),
  runPurpose: z.string().nullable(),
  receivedAt: z.string().nullable(),
  updatedAt: z.string(),
  retrievalError: z.string().nullable(),
  retrievalStatus: z.number().nullable(),
  retrievalAt: z.string().nullable(),
});

const shipmentRow = z.object({
  shortcode: z.string(),
  name: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  observations: z.number(),
});

const shopRow = z.object({
  shortcode: z.string(),
  name: z.string().nullable(),
});

// SAFETY: the column is typed `EmailStructuredSignals`; this read only narrows `unknown`.
const parcelsOf = (signals: unknown): EmailStructuredSignals | null =>
  signals && typeof signals === "object" && "parcels" in signals
    ? (signals as EmailStructuredSignals)
    : null;

type EmailRow = z.infer<typeof emailRow>;

/** Everything one Email's inspector reads, loaded once. */
async function readEmailFacts(db: Database, code: string, actor: ActorContext) {
  const [email] = await operatorRows(
    db,
    emailRow,
    sql`SELECT e.id::text AS id, e.shortcode, e."hasAcceptedSource", EXISTS (SELECT 1 FROM "LedgerParty" p WHERE p.id = e."ledgerPartyId" AND p."userId" = ${actor.userId} AND ${notDeleted("p")}) AS owned,
      e."ledgerPartyId"::text AS "ledgerPartyId", e."mailboxId", e."orderMailId"::text AS "orderMailId", e."messageId", e.checksum, e."mailKeysChecksum", e.status, e.classification, e."classificationStage", e."classificationReason",
      e."structuredSignals", e."trackingKeys", e."orderKeys", e."importAttempts", e."contentClearedAt" IS NOT NULL AS "contentCleared",
      r.shortcode AS "runId", r.purpose AS "runPurpose", ${isoText(sql`e."receivedAt"`)} AS "receivedAt", ${isoText(sql`e."updatedAt"`)} AS "updatedAt",
      f.error AS "retrievalError", f."httpStatus" AS "retrievalStatus", ${isoText(sql`f."createdAt"`)} AS "retrievalAt"
    FROM (SELECT "Email".*, EXISTS (${emailAcceptedEvidenceSql()}) AS "hasAcceptedSource" FROM "Email") e LEFT JOIN "Run" r ON r.id = e."runId"
    LEFT JOIN LATERAL (SELECT * FROM "EmailRetrievalFailure" x WHERE x."emailId" = e.id ORDER BY x."createdAt" DESC LIMIT 1) f ON true
    WHERE e.shortcode = ${code} AND ${notDeleted("e")} LIMIT 1`,
  );
  if (!email || !email.owned) return email ?? null;
  const emailId = parseEntityId("email", email.id);
  const [outcomes, purchases, links, shipments, runs] = await Promise.all([
    loadEmailImportOutcomes(db, [{ id: email.id }]),
    readEmailPurchaseAssociations(db, emailId),
    operatorRows(
      db,
      linkRow,
      sql`SELECT ${trackingLinkColumns} FROM "ShipmentTrackingLink" l LEFT JOIN "Shipment" s ON s.id = l."shipmentId"
      WHERE l."emailId" = ${email.id}::uuid ORDER BY l."createdAt" LIMIT 20`,
    ),
    operatorRows(
      db,
      shipmentRow,
      sql`SELECT s.shortcode, s.name, s."trackingNumber", count(o.id)::int AS observations
      FROM "ShipmentSourceCapture" c JOIN "ShipmentObservation" o ON o."sourceCaptureId" = c.id JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
      WHERE c."emailId" = ${email.id}::uuid GROUP BY s.id ORDER BY s.shortcode LIMIT 20`,
    ),
    readRuns(
      db,
      email.orderMailId
        ? sql`(r.id = (SELECT "runId" FROM "Email" WHERE id = ${email.id}::uuid)
          OR (jsonb_typeof(r.input->'sources') = 'array' AND r.input->'sources' @> jsonb_build_array(jsonb_build_object('orderMailId', ${email.orderMailId}::text))))`
        : sql`r.id = (SELECT "runId" FROM "Email" WHERE id = ${email.id}::uuid)`,
      6,
    ),
  ]);
  const shopOrders = await operatorRows(
    db,
    shopRow,
    sql`SELECT so.shortcode, so."displayName" AS name FROM "ShopOrder" so
    WHERE ${notDeleted("so")} AND (upper(so."shopifyOrderId") = ANY(${textArrayParam(email.orderKeys ?? [])})
      OR upper(ltrim(so."displayName", '#')) = ANY(${textArrayParam(email.orderKeys ?? [])})
      OR so."linkedPurchaseId" = ANY(${uuidArrayParam(purchases.map((row) => row.id))}))
    ORDER BY so.shortcode LIMIT 10`,
  );
  const outcome = outcomes.get(email.id);
  const signals = parcelsOf(email.structuredSignals);
  const latestRun = runs[0];
  const settled =
    email.status === emailStatus.enum.completed ||
    email.status === emailStatus.enum.excluded;
  const budget = email.checksum
    ? await readMailAttemptBudget(db, {
        ledgerPartyId: parseEntityId("ledgerParty", email.ledgerPartyId),
        mailboxId: email.mailboxId,
        messageId: email.messageId,
        checksum: email.checksum,
      })
    : null;
  const extractionExhausted = Boolean(
    budget &&
    !settled &&
    budget.primaryCharged >= budget.primarySlots &&
    budget.escalationCharged >= budget.escalationSlots,
  );
  const hasPendingCommit = budget?.hasPendingCommit ?? false;
  const extraction =
    budget &&
    (budget.primaryCharged > 0 ||
      budget.escalationCharged > 0 ||
      budget.hasPendingCommit)
      ? `extraction attempts: ${budget.primaryCharged}/${budget.primarySlots} primary · ${budget.escalationCharged}/${budget.escalationSlots} escalation${budget.hasPendingCommit ? " · uncertain commit pending" : ""}`
      : null;
  const holder = email.runPurpose === "mail_import" ? email.runId : null;
  const holderRun = holder
    ? runs.find((run) => run.shortcode === holder)
    : undefined;
  // Where the Email waits in Mail import, most urgent first.
  const queue = extractionExhausted
    ? "Extraction attempts exhausted"
    : hasPendingCommit
      ? "Pending uncertain commit replay"
      : settled
        ? null
        : holder
          ? holderRun?.status === "running"
            ? "Researching in its active Mail import"
            : `Held by a ${(holderRun?.status ?? "settled").replaceAll("_", " ")} Mail import`
          : email.status === emailStatus.enum.pending &&
              email.classification === mailboxClassification.enum.related
            ? "Queued for import"
            : email.status === emailStatus.enum.pending &&
                (!email.classification ||
                  email.classification === mailboxClassification.enum.uncertain)
              ? "Waiting on classification"
              : null;
  const stuck =
    (email.status === emailStatus.enum.unsettled ||
      email.status === emailStatus.enum.pending ||
      email.status === emailStatus.enum.researching) &&
    Date.now() - Date.parse(email.updatedAt) > STALE_UNSETTLED_MS;
  const refusal = outcome?.reason
    ? `${outcome.category ? `${outcome.category.replaceAll("_", " ")}: ` : ""}${outcome.reason}`
    : null;
  const attempts = email.importAttempts
    ? `${countLabel(email.importAttempts.count, "attempt")}${email.importAttempts.transient ? ` (${email.importAttempts.transient} transient)` : ""}`
    : null;
  return {
    email,
    outcome,
    missingSource: outcome?.outcome === "imported" && !email.hasAcceptedSource,
    purchases,
    links,
    shipments,
    runs,
    shopOrders,
    signals,
    latestRun,
    runHealth: runsHealth(runs),
    settled,
    stuck,
    refusal,
    attempts,
    extraction,
    extractionExhausted,
    hasPendingCommit,
    queue,
    fetchFailed: email.retrievalError !== null && email.checksum === null,
    signalsCurrent:
      signals !== null && email.mailKeysChecksum === email.checksum,
    // Shipment evidence recorded with no Run behind the Email came from the ingest fast path.
    fastPath: shipments.length > 0 && !latestRun && !email.runId,
  };
}
type EmailFacts = Exclude<
  Awaited<ReturnType<typeof readEmailFacts>>,
  EmailRow | null
>;

function emailHealth(facts: EmailFacts): OperatorHealth {
  const { email, outcome, runHealth } = facts;
  if (facts.fetchFailed || runHealth?.health === "error") return "error";
  if (facts.stuck || runHealth?.health === "stalled") return "stalled";
  if (
    facts.missingSource ||
    facts.extractionExhausted ||
    facts.hasPendingCommit ||
    email.status === emailStatus.enum.unsettled ||
    email.classification === mailboxClassification.enum.uncertain ||
    outcome?.outcome === "failed" ||
    outcome?.outcome === "unresolved_exhausted" ||
    outcome?.outcome === "needs_member"
  )
    return "warning";
  return "ok";
}

function emailSummary(facts: EmailFacts): string {
  const { email, outcome, settled } = facts;
  const state = facts.fetchFailed
    ? `Fetch failed${email.retrievalStatus ? ` (HTTP ${email.retrievalStatus})` : ""}`
    : facts.stuck
      ? `Stalled ${email.status}`
      : facts.missingSource
        ? "Missing Purchase source"
        : settled
          ? `Settled${outcome?.outcome ? ` · ${outcome.outcome.replaceAll("_", " ")}` : ""}`
          : `${email.status[0]!.toUpperCase()}${email.status.slice(1)}`;
  return [
    state,
    facts.queue,
    facts.refusal && !settled ? facts.refusal : null,
    facts.attempts,
    facts.extraction,
    formatDuration(facts.latestRun?.durationMs),
  ]
    .filter(Boolean)
    .join(" · ");
}

function pipelineStages(facts: EmailFacts): ReportRecordRow[] {
  const {
    email,
    outcome,
    signals,
    links,
    latestRun,
    attempts,
    extraction,
    extractionExhausted,
    hasPendingCommit,
    queue,
    fastPath,
    settled,
    stuck,
    refusal,
    fetchFailed,
    signalsCurrent,
  } = facts;
  const blocked = extractionExhausted || hasPendingCommit;
  return [
    {
      entity: null,
      id: null,
      key: "stage:fetched",
      title: "Fetched",
      trailing: null,
      at: email.receivedAt ?? undefined,
      state: fetchFailed
        ? { kind: "failed", label: "Fetch failed" }
        : email.contentCleared
          ? { kind: "skipped", label: "Content cleared" }
          : { kind: "done", label: "Retained" },
      lines: email.retrievalError
        ? [
            {
              text: `${email.retrievalStatus ? `HTTP ${email.retrievalStatus} · ` : ""}${email.retrievalError.slice(0, 400)}`,
              tone: fetchFailed ? "destructive" : "muted",
            },
          ]
        : undefined,
    },
    {
      entity: null,
      id: null,
      key: "stage:signals",
      title: "Structured signals and unwrapped links",
      trailing: null,
      state: signals
        ? signalsCurrent
          ? { kind: "done", label: "Read" }
          : { kind: "warning", label: "Out of date" }
        : { kind: "not_reached", label: "Not read" },
      lines: signals
        ? [
            {
              text: [
                countLabel(signals.parcels.length, "parcel"),
                countLabel(signals.orders.length, "order"),
                `${countLabel(signals.trackingLinks.length, "tracking link")} (${signals.trackingLinks.filter((link) => link.wrapped).length} wrapped)`,
                signals.carrierFeed
                  ? signals.carrierFeed.replaceAll("_", " ")
                  : null,
              ]
                .filter(Boolean)
                .join(" · "),
            },
            ...(links.length
              ? [
                  {
                    text: `${countLabel(links.length, "public tracking page")} registered`,
                    tone: "muted" as const,
                  },
                ]
              : []),
          ]
        : undefined,
    },
    {
      entity: null,
      id: null,
      key: "stage:classified",
      title: "Classified",
      trailing: null,
      state: !email.classification
        ? { kind: "not_reached", label: "Not classified" }
        : email.classification === "uncertain"
          ? { kind: "warning", label: "Uncertain" }
          : { kind: "done", label: email.classification },
      badges: email.classificationStage
        ? [{ label: email.classificationStage, tone: "muted" }]
        : undefined,
      lines: email.classificationReason
        ? [{ text: email.classificationReason.slice(0, 400), tone: "muted" }]
        : undefined,
    },
    {
      entity: latestRun ? "run" : null,
      id: latestRun?.shortcode ?? null,
      key: "stage:import",
      title: fastPath ? "Fast path" : "Pi import",
      trailing: formatDuration(latestRun?.durationMs),
      at: latestRun?.startedAt,
      state: fastPath
        ? { kind: "done", label: "Recorded without a Run" }
        : blocked && queue
          ? { kind: "warning", label: queue }
          : latestRun
            ? operatorRunRow(latestRun).state
            : queue
              ? { kind: "not_reached", label: queue }
              : email.classification === "related"
                ? { kind: "not_reached", label: "Not admitted" }
                : { kind: "skipped", label: "Not needed" },
      lines: [
        // The row's state shows the latest Run; the queue says where the Email waits now.
        ...(queue && !blocked && latestRun && !fastPath
          ? [{ text: queue, tone: "muted" as const }]
          : []),
        ...(extraction
          ? [
              {
                text: extraction,
                tone: blocked ? ("warning" as const) : ("muted" as const),
              },
            ]
          : []),
      ],
      badges: [
        ...(attempts ? [{ label: attempts, tone: "muted" as const }] : []),
        ...(latestRun?.failureCode
          ? [{ label: latestRun.failureCode, tone: "destructive" as const }]
          : []),
      ],
      externalLink: latestRun
        ? operatorRunRow(latestRun).externalLink
        : undefined,
    },
    {
      entity: null,
      id: null,
      key: "stage:settled",
      title: facts.missingSource ? "Review import" : "Settled",
      trailing: null,
      at: settled ? email.updatedAt : undefined,
      state: facts.missingSource
        ? { kind: "warning", label: "Missing Purchase source" }
        : settled
          ? {
              kind: "done",
              label: outcome?.outcome?.replaceAll("_", " ") ?? "Completed",
            }
          : stuck
            ? { kind: "warning", label: `Stalled ${email.status}` }
            : email.status === emailStatus.enum.unsettled
              ? { kind: "warning", label: "Unsettled" }
              : { kind: "running", label: email.status },
      lines: refusal
        ? [
            {
              text: refusal,
              tone: settled ? "muted" : "warning",
            },
          ]
        : undefined,
    },
  ];
}

function signalRows(facts: EmailFacts): ReportRecordRow[] {
  const { email, signals } = facts;
  const parcels = signals?.parcels ?? [];
  return [
    ...parcels.map((parcel, index): ReportRecordRow => ({
      entity: null,
      id: null,
      key: `parcel:${index}`,
      title:
        [parcel.carrierName, parcel.trackingNumber]
          .filter(Boolean)
          .join(" · ") || "Parcel",
      trailing: parcel.status?.replaceAll("_", " ") ?? null,
      badges: [{ label: parcel.source.replaceAll("_", " "), tone: "muted" }],
      lines: [
        ...(parcel.expectedArrivalFrom || parcel.expectedArrivalUntil
          ? [
              {
                text: `Expected ${[parcel.expectedArrivalFrom, parcel.expectedArrivalUntil].filter(Boolean).join(" – ")}`,
              },
            ]
          : []),
        ...(parcel.items.length
          ? [
              {
                text: parcel.items.slice(0, 4).join(", "),
                tone: "muted" as const,
              },
            ]
          : []),
        ...(parcel.rawStatus
          ? [{ text: parcel.rawStatus, tone: "muted" as const }]
          : []),
      ],
    })),
    ...(signals?.orders ?? []).map((order, index): ReportRecordRow => ({
      entity: null,
      id: null,
      key: `order:${index}`,
      title:
        `${order.kind === "invoice" ? "Invoice" : "Order"} ${order.orderNumber ?? ""}`.trim(),
      trailing: order.totalPrice
        ? `${order.totalPrice} ${order.currency ?? ""}`.trim()
        : null,
      badges: [
        { label: order.source.replaceAll("_", " "), tone: "muted" },
        ...(order.orderStatus
          ? [{ label: order.orderStatus, tone: "muted" as const }]
          : []),
      ],
      lines: [
        {
          text: `${order.merchantName ?? "Unknown merchant"} · ${countLabel(order.lineItemCount, "line")}`,
          tone: "muted",
        },
      ],
    })),
    ...(email.trackingKeys ?? []).map((key): ReportRecordRow => ({
      entity: null,
      id: null,
      key: `tracking:${key.number}`,
      title: key.number,
      trailing: null,
      badges: [
        {
          label: key.carrier ?? "Unrecognized carrier",
          tone: key.carrier ? "muted" : "warning",
        },
      ],
      lines: [{ text: "Tracking key", tone: "muted" }],
    })),
    ...(email.orderKeys ?? []).map((key): ReportRecordRow => ({
      entity: null,
      id: null,
      key: `orderKey:${key}`,
      title: key,
      trailing: null,
      lines: [{ text: "Order key", tone: "muted" }],
    })),
  ];
}

function convergedRows(facts: EmailFacts): ReportRecordRow[] {
  const { purchases, shipments, shopOrders, fastPath } = facts;
  return [
    ...purchases.map((row): ReportRecordRow => ({
      entity: "purchase",
      id: row.shortcode,
      title: row.orderId ? `Order ${row.orderId}` : "Purchase",
      trailing: row.date ?? null,
      badges: [
        {
          label: row.kind === "accepted" ? "Import source" : "Linked",
          tone: "positive",
        },
        ...(row.purchaseDeleted
          ? [{ label: "Deleted", tone: "warning" as const }]
          : []),
      ],
    })),
    ...shipments.map((row): ReportRecordRow => ({
      entity: "shipment",
      id: row.shortcode,
      title: row.name ?? row.trackingNumber ?? "Shipment",
      trailing: `${row.observations} obs.`,
      badges: [{ label: fastPath ? "Fast path" : "Recorded", tone: "muted" }],
    })),
    ...shopOrders.map((row): ReportRecordRow => ({
      entity: "shopOrder",
      id: row.shortcode,
      title: row.name ?? "Shop order",
      trailing: null,
      badges: [{ label: "Same order", tone: "muted" }],
    })),
  ];
}

function emailCommands(
  facts: EmailFacts,
  code: string,
  health: OperatorHealth,
): ReportCommand[] {
  const { email, signals, links, settled } = facts;
  const commands: ReportCommand[] = [];
  if (
    email.checksum &&
    email.classification === "related" &&
    !email.contentCleared
  )
    commands.push({
      id: `operator:reprocess:${email.shortcode}`,
      label: "Reprocess email",
      prominent: health !== "ok" && !facts.missingSource,
      confirm:
        "Start a new import of this Email at its current original? Member decisions and accepted evidence are kept.",
      request: operationCommandRequest(purchaseImportContract, "emailImport", {
        items: [{ id: code, expectedChecksum: email.checksum }],
      }),
    });
  commands.push({
    id: `operator:reclassify:${email.shortcode}`,
    label: "Reclassify",
    prominent: false,
    confirm:
      "Rerun rule, the decision model and the relevance model from this Email's Gmail original?",
    request: operationCommandRequest(
      purchaseImportContract,
      "emailReclassify",
      {
        ids: [code],
      },
    ),
  });
  if (signals?.trackingLinks.length || links.length)
    commands.push({
      id: `operator:fetch-links:${email.shortcode}`,
      label: "Fetch tracking links",
      prominent: false,
      confirm: null,
      request: operationCommandRequest(
        shipmentContract,
        "fetch_tracking_links",
        {
          emailId: code,
          poll: true,
        },
      ),
    });
  if (email.checksum && !settled)
    commands.push({
      id: `operator:dismiss:${email.shortcode}`,
      label: "Dismiss non-actionable",
      prominent: false,
      confirm:
        "Complete this Email without recording a Purchase, Shipment or money? Its original and classification stay so it can be reprocessed.",
      inputs: [
        {
          kind: "choice",
          key: "category",
          label: "Why",
          options: [
            { value: "review_request", label: "Review request" },
            { value: "thank_you", label: "Thank-you without details" },
            { value: "marketing", label: "Marketing" },
            { value: "account_notice", label: "Account or security notice" },
            { value: "statement_notice", label: "Statement notice" },
            { value: "duplicate_echo", label: "Duplicate echo" },
            { value: "other", label: "Other" },
          ],
          initial: null,
        },
        { kind: "text", key: "reason", label: "Reason", initial: null },
      ],
      request: operationCommandRequest(
        purchaseImportContract,
        "mailResolve",
        {
          mailboxId: email.mailboxId,
          messageId: email.messageId,
          checksum: email.checksum,
          disposition: {
            kind: "dismissed_non_actionable",
            category: "other",
            reason: "",
          },
        },
        { category: "disposition.category", reason: "disposition.reason" },
      ),
    });

  return commands;
}

/**
 * `email.operator`: the ingestion pipeline (fetched → structured signals and unwrapped links →
 * classified → fast path or Pi → settled), the signals it read, the exact reason it stopped and
 * the records it converged on, with the recovery commands that apply.
 */
export async function emailOperatorReport(
  db: Database,
  code: string,
  _viewer: ReportViewer,
  actor: ActorContext,
): Promise<EntityReportOut> {
  const facts = await readEmailFacts(db, code, actor);
  if (!facts)
    return {
      blocks: [{ kind: "note", text: "This Email is deleted.", tone: "muted" }],
    };
  if (!("email" in facts)) {
    const household = await householdEmailImport(db, code, actor);
    return {
      blocks: [
        {
          kind: "note",
          text: "This Email belongs to another member's mailbox; its pipeline is shown to its owner.",
          tone: "muted",
        },
        ...(household?.blocks ?? []),
      ],
    };
  }
  const { links, latestRun, runHealth, refusal, settled, email } = facts;
  const health = emailHealth(facts);
  const commands = emailCommands(facts, code, health);
  const blocks: ReportBlock[] = [
    {
      kind: "records",
      key: "operator:pipeline",
      title: "Ingestion pipeline",
      presentation: "timeline",
      empty: "No pipeline steps.",
      rows: pipelineStages(facts),
      commands,
    },
    ...(refusal && !settled
      ? [
          {
            kind: "note" as const,
            text: refusal,
            strong: true,
            tone: "warning" as const,
          },
        ]
      : []),
    {
      kind: "records",
      key: "operator:converged",
      title: "Converged records",
      empty: "No Purchase, Shipment or Shop order is linked yet.",
      rows: convergedRows(facts),
    },
    {
      kind: "records",
      key: "operator:signals",
      title: "Signals",
      empty: "No structured signal, tracking number or order number was read.",
      rows: signalRows(facts),
    },
    ...(links.length
      ? [
          {
            kind: "records" as const,
            key: "operator:links",
            title: "Tracking pages",
            empty: "No tracking page registered.",
            rows: links.map(trackingLinkRow),
          },
        ]
      : []),
  ];
  return {
    blocks,
    operator: {
      health,
      summary: emailSummary(facts),
      sentryUrl: runHealth?.health === "error" ? runHealth.sentryUrl : null,
      cloudflareUrl:
        runHealth?.health === "error" ? runHealth.cloudflareUrl : null,
      durationMs:
        latestRun?.durationMs === null || latestRun === undefined
          ? null
          : Math.round(latestRun.durationMs),
      runId: latestRun?.shortcode ?? email.runId,
    },
  };
}
