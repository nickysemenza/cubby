import { auditLogActionSchema } from "@cubby/schemas/audit";
import {
  clientAppName,
  writeSourceLabels,
  writeSourceSchema,
} from "@cubby/schemas/context";
import {
  DATA_SOURCES,
  evidenceRoute,
  evidenceRouteLabel,
  type EvidenceRoute,
} from "@cubby/schemas/data-sources";
import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  parseEntityId,
  type LedgerPartyId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type { RecordTrace } from "@cubby/schemas/observability";
import {
  RUN_PURPOSE_LABEL,
  runCause,
  runPurpose,
  runTrigger,
} from "@cubby/schemas/run-fields";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import { reportRows } from "~/domains/observability/server/repo/query";
import {
  acceptedOrderLinesOfRowSql,
  acceptedOrdersBoundToSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { readItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { pageRouteOf } from "~/domains/retailer-capture/server/policy/browser-policy";
import {
  BILLING_READING,
  BILLING_READING_PREFIX,
} from "~/domains/retailer-capture/server/repo/open-charges";
import { readRepairWriteHistory } from "~/domains/retailer-capture/server/repo/repair-writes";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { storedScalarSql } from "~/server/db/helpers/transform";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { readStoredChanges } from "~/server/generic/audit-log/repo/audit-log";

const UUID_SQL_PATTERN =
  "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

export type TraceHop = RecordTrace["hops"][number];
export type TraceFieldHop = RecordTrace["fieldHops"][number];
export type TraceRoot = {
  entity: ShortcodeEntity;
  id: string;
  shortcode: string;
};
export type TraceChange = { from?: unknown; to?: unknown };
export type TraceRef = {
  entity: ShortcodeEntity;
  id: string;
  shortcode: string;
};

export type TraceEvent = {
  kind: TraceHop["kind"];
  at: string;
  label: string;
  actor: string | null;
  clientName: string | null;
  route: EvidenceRoute | null;
  reason: string | null;
  record: TraceRef | null;
  run: TraceRef | null;
  visible: boolean;
  changes: Record<string, TraceChange>;
  ids: string[];
  follows: string[];
  source?: "audit" | "evidence" | "receipt" | "settlement";
  foldKey?: string;
  receiptRef?: string;
  consumedObservationId?: string | null;
  observationId?: string | null;
  createdRoot?: boolean;
};

const AUDIT_HISTORY_LIMIT = 60;

/**
 * Records only their owner sees: no trace for anyone else, and a replaced link
 * to one keeps no name.
 */
export const OWNER_ONLY = new Set<ShortcodeEntity>([
  "email",
  "run",
  "shopOrder",
  "vendorAccount",
]);

const REPAIR_VERB = {
  fill_from_billing: "Billing history fill",
  save_order_page: "Saved order page",
  link_products: "Linked product",
  save_product_cover: "Saved product cover",
} as const;

const text = z.string().nullable();

const auditRowSchema = z.object({
  action: z.string(),
  changes: z.unknown(),
  provenanceInputs: z.unknown(),
  actor: text,
  writeSource: writeSourceSchema.nullable(),
  clientName: text,
  runId: text,
  runShortcode: text,
  runPurpose: text,
  hasCoordinatorModel: z.boolean(),
  runVisible: z.boolean(),
  hasProvenance: z.boolean(),
  foldKey: text,
  parentRunId: text,
  predecessorRunId: text,
  at: z.iso.datetime(),
});

const orderEvidenceRowSchema = z.object({
  observationId: text,
  route: evidenceRoute.nullable(),
  emailId: text,
  emailShortcode: text,
  runId: text,
  runShortcode: text,
  runPurpose: text,
  actor: text,
  visible: z.boolean(),
  parentRunId: text,
  predecessorRunId: text,
  at: z.iso.datetime(),
});

const settlementRowSchema = z.object({
  transactionId: text,
  transactionShortcode: text,
  allocatedAt: text,
  observedAt: text,
  importId: text,
  importShortcode: text,
  importSource: text,
  importedAt: text,
});

const receiptMetaRowSchema = z.object({
  receiptRef: z.string(),
  visible: z.boolean(),
  runShortcode: text,
  runPurpose: text,
  runActor: text,
  cause: text,
  trigger: text,
  parentRunId: text,
  predecessorRunId: text,
  hasAdmission: z.boolean(),
  admissionEmailId: text,
  admissionEmailShortcode: text,
  piTaskId: text,
  mailShortcode: text,
  actorName: text,
  undoActorName: text,
  hasBillingReading: z.boolean(),
});

const rootRowSchema = z.object({
  row: z.record(z.string(), z.unknown()),
  purchaseId: text,
});

const compact = (values: (string | null | undefined)[]): string[] =>
  values.filter((value): value is string => Boolean(value));

const makeRef = (
  entity: ShortcodeEntity,
  id: string | null | undefined,
  shortcode: string | null | undefined,
): TraceRef | null => (id && shortcode ? { entity, id, shortcode } : null);

const makeEvent = (
  base: Pick<TraceEvent, "kind" | "at" | "label" | "visible"> &
    Partial<TraceEvent>,
): TraceEvent => ({
  actor: null,
  clientName: null,
  route: null,
  reason: null,
  record: null,
  run: null,
  changes: {},
  ids: [],
  follows: [],
  ...base,
});

const partyMatchesSql = (column: SQL, member: LedgerPartyId | null) =>
  sql`coalesce(${column} = ${member}::uuid, false)`;

const runVisibleSql = (member: LedgerPartyId | null) =>
  sql`(r.id IS NOT NULL AND ${notDeleted("r")}
    AND (r."ledgerPartyId" IS NULL OR ${partyMatchesSql(sql`r."ledgerPartyId"`, member)}))`;

const sourceDisplayLabel = (slug: string | null): string | null =>
  slug
    ? (Object.entries(DATA_SOURCES).find(([key]) => key === slug)?.[1].label ??
      slug)
    : null;

function columnToFieldMap(entity: ShortcodeEntity): Map<string, string> {
  return new Map(
    entityFieldModels[entity].storage.flatMap((col) => [
      [col.key, col.key],
      [col.column, col.key],
    ]),
  );
}

function parseAuditChanges(
  raw: unknown,
  columnToField: ReadonlyMap<string, string>,
): Record<string, TraceChange> | null {
  if (raw == null) return {};
  try {
    return Object.fromEntries(
      Object.entries(readStoredChanges(raw)).map(([key, diff]) => [
        columnToField.get(key) ?? key,
        diff,
      ]),
    );
  } catch {
    return null;
  }
}

function provenanceInputIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const obj = entry as Record<string, unknown>;
    const id = obj.id ?? obj.entityId ?? obj.observationId ?? obj.emailId;
    return typeof id === "string" ? [id] : [];
  });
}

function formatReceiptReason(
  meta: z.infer<typeof receiptMetaRowSchema> | undefined,
  isBillingFill: boolean,
): string | null {
  if (!meta) return null;
  if (!isBillingFill && meta.hasAdmission) {
    return "Scheduled repair";
  }
  if (meta.cause === runCause.enum.member_request) return "Requested by member";
  if (
    meta.cause === runCause.enum.scheduled ||
    meta.trigger === runTrigger.enum.scheduled
  ) {
    return "Scheduled repair";
  }
  return null;
}

function auditEventLabel(
  row: z.infer<typeof auditRowSchema>,
  isAutomatic: boolean,
  isPi: boolean,
): string {
  if (row.action === auditLogActionSchema.enum.delete) return "Deleted";
  // Billing fills were stamped `pi_repair` too, so the source alone never says Pi.
  if (
    row.writeSource &&
    (isPi || row.writeSource !== writeSourceSchema.enum.pi_repair)
  )
    return writeSourceLabels[row.writeSource];
  if (row.action === auditLogActionSchema.enum.create) return "Created";
  const purpose = runPurpose.safeParse(row.runPurpose);
  return isAutomatic && purpose.success
    ? RUN_PURPOSE_LABEL[purpose.data]
    : "Updated";
}

async function readRootRecord(
  db: Database,
  root: TraceRoot,
  member: LedgerPartyId | null,
): Promise<z.infer<typeof rootRowSchema> | null> {
  const table = SHORTCODE_TABLE[root.entity];
  const columns = getTableColumns(table);
  const model = entityFieldModels[root.entity];
  const storageByKey = new Map(
    model.storage.map((entry) => [entry.key, entry]),
  );
  const pairs: SQL[] = [];
  for (const fieldKey of model.audit) {
    const storage = storageByKey.get(fieldKey);
    const scalar = storedScalarSql(columns, fieldKey, storage?.specialized);
    if (!scalar) continue;
    const expr =
      storage?.kind === "timestamp" ? isoTimestampSql(scalar) : scalar;
    pairs.push(sql`${fieldKey}::text, ${expr}`);
  }
  const rowExpr =
    pairs.length > 0
      ? sql`jsonb_build_object(${sql.join(pairs, sql`, `)})`
      : sql`'{}'::jsonb`;
  const purchaseIdExpr =
    root.entity === "expense" && "purchaseId" in columns
      ? sql`${columns.purchaseId}::text`
      : sql`NULL::text`;

  const ownerColumn =
    OWNER_ONLY.has(root.entity) && "ledgerPartyId" in columns
      ? sql`${columns.ledgerPartyId}`
      : null;
  // A Run without an owner is the household's.
  const ownerFilter = ownerColumn
    ? sql`AND (${partyMatchesSql(ownerColumn, member)}
        OR (${root.entity === "run"}::boolean AND ${ownerColumn} IS NULL))`
    : sql``;
  const [found] = await reportRows(
    db,
    rootRowSchema,
    sql`SELECT ${rowExpr} AS row, ${purchaseIdExpr} AS "purchaseId"
      FROM ${table}
      WHERE ${columns.id} = ${root.id}::uuid ${ownerFilter}
      LIMIT 1`,
  );
  return found ?? null;
}

async function readAuditEvents(
  db: Database,
  root: TraceRoot,
  member: LedgerPartyId | null,
) {
  const columns = sql`
    a.action, a.changes, a.provenance->'inputs' AS "provenanceInputs",
    u.name AS actor, a."writeSource", a."clientName", a."runId"::text AS "runId",
    r.shortcode AS "runShortcode", r.purpose AS "runPurpose",
    (r."coordinatorModel" IS NOT NULL) AS "hasCoordinatorModel",
    ${runVisibleSql(member)} AS "runVisible",
    (a.provenance IS NOT NULL) AS "hasProvenance",
    CASE
      WHEN a.action = ${auditLogActionSchema.enum.update} AND a."runId" IS NOT NULL
      THEN concat_ws('|', a."runId", a."userId", a.channel, coalesce(a."writeSource", ''),
        coalesce(a."clientName", ''), coalesce(a."oauthClientId", ''), a.provenance IS NOT NULL)
    END AS "foldKey",
    r."parentRunId"::text AS "parentRunId", r."predecessorRunId"::text AS "predecessorRunId",
    ${isoTimestampSql(sql`a."createdAt"`)} AS at`;
  const fromWhere = sql`
    FROM "AuditLog" a
    LEFT JOIN "user" u ON u.id = a."userId"
    LEFT JOIN "Run" r ON r.id = a."runId"
    WHERE a."entityKind" = ${root.entity} AND a."entityId" = ${root.id}::uuid`;

  const rows = await reportRows(
    db,
    auditRowSchema,
    sql`(SELECT ${columns} ${fromWhere} AND a.action = ${auditLogActionSchema.enum.create}
          ORDER BY a."createdAt" ASC, a.id ASC LIMIT 1)
        UNION ALL
        (SELECT ${columns} ${fromWhere} AND a.action <> ${auditLogActionSchema.enum.create}
          ORDER BY a."createdAt" DESC, a.id DESC LIMIT ${AUDIT_HISTORY_LIMIT + 1})`,
  );

  const columnToField = columnToFieldMap(root.entity);
  const createRow =
    rows.find((row) => row.action === auditLogActionSchema.enum.create) ?? null;
  const nonCreateRows = rows.filter(
    (row) => row.action !== auditLogActionSchema.enum.create,
  );
  const keptRows = [
    ...(createRow ? [createRow] : []),
    ...nonCreateRows.slice(0, AUDIT_HISTORY_LIMIT).reverse(),
  ];

  let malformedChanges = false;
  const events = keptRows.map((row) => {
    const isCreate = row.action === auditLogActionSchema.enum.create;
    const isSession = row.runPurpose === runPurpose.enum.member_session;
    const isAutomatic = row.runId !== null && !isSession;
    const isPi =
      isAutomatic &&
      row.hasCoordinatorModel &&
      row.runPurpose !== runPurpose.enum.file_import &&
      (row.writeSource === null ||
        row.writeSource === writeSourceSchema.enum.pi_repair);
    const actor = isPi
      ? "Pi"
      : isAutomatic || row.hasProvenance
        ? row.writeSource === writeSourceSchema.enum.bank_booking
          ? (row.actor ?? "Cubby")
          : "Cubby"
        : row.actor;
    const changes = parseAuditChanges(row.changes, columnToField);
    if (changes === null) malformedChanges = true;
    return makeEvent({
      kind: isCreate ? "creation" : "update",
      at: row.at,
      label: auditEventLabel(row, isAutomatic, isPi),
      actor,
      clientName: row.clientName ? clientAppName(row.clientName) : null,
      run: isSession ? null : makeRef("run", row.runId, row.runShortcode),
      visible: row.runId === null || row.runVisible,
      changes: changes ?? {},
      ids: row.runId && !isSession ? [row.runId] : [],
      follows: compact([
        row.parentRunId,
        row.predecessorRunId,
        ...provenanceInputIds(row.provenanceInputs),
      ]),
      source: "audit",
      foldKey: isCreate ? undefined : (row.foldKey ?? undefined),
    });
  });

  return {
    events,
    truncated: malformedChanges || nonCreateRows.length > AUDIT_HISTORY_LIMIT,
    createAt: createRow?.at ?? null,
  };
}

async function readOrderEvidenceEvents(
  db: Database,
  root: TraceRoot,
  purchaseId: PurchaseId,
  member: LedgerPartyId | null,
): Promise<TraceEvent[]> {
  const accepted = acceptedOrdersBoundToSql(
    (col) => sql`${col} = ${purchaseId}::uuid`,
  );
  const emailVisible = sql`(${notDeleted("e")} AND ${partyMatchesSql(sql`e."ledgerPartyId"`, member)})`;
  const expenseFilter =
    root.entity === "expense"
      ? sql`WHERE EXISTS (SELECT 1 FROM ${acceptedOrderLinesOfRowSql("a")} line
          WHERE line."expenseId" = ${root.id}::uuid)`
      : sql``;
  const emailLinks =
    root.entity === "purchase"
      ? sql`UNION ALL
        SELECT NULL::text, NULL::text, e.id::text, e.shortcode, e."runId"::text,
          r.shortcode, r.purpose, r."actorName",
          (${emailVisible} AND (e."runId" IS NULL OR ${runVisibleSql(member)})),
          r."parentRunId"::text, r."predecessorRunId"::text,
          ${isoTimestampSql(sql`coalesce(e."receivedAt", d."createdAt", e."createdAt")`)}
        FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT ${purchaseId}::uuid AS id`)} d
        JOIN "Email" e ON e.id = d."emailId"
        LEFT JOIN "Run" r ON r.id = e."runId"
        WHERE d.active AND d.decision = ${emailPurchaseLinkState.enum.linked}`
      : sql``;

  const rows = await reportRows(
    db,
    orderEvidenceRowSchema,
    sql`SELECT a.id::text AS "observationId", a.route, a."emailId"::text AS "emailId",
        e.shortcode AS "emailShortcode", a."runId"::text AS "runId",
        r.shortcode AS "runShortcode", r.purpose AS "runPurpose", r."actorName" AS actor,
        ((a."ledgerPartyId" IS NULL OR ${partyMatchesSql(sql`a."ledgerPartyId"`, member)})
          AND (a."emailId" IS NULL OR (e.id IS NOT NULL AND ${emailVisible}))
          AND (a."runId" IS NULL OR ${runVisibleSql(member)})) AS visible,
        r."parentRunId"::text AS "parentRunId", r."predecessorRunId"::text AS "predecessorRunId",
        ${isoTimestampSql(sql`coalesce(e."receivedAt", a."createdAt")`)} AS at
      FROM ${accepted} a
      LEFT JOIN "Email" e ON e.id = a."emailId"
      LEFT JOIN "Run" r ON r.id = a."runId"
      ${expenseFilter}
      ${emailLinks}`,
  );

  return rows.map((row) => {
    const isMail = row.emailId !== null;
    const isSession = row.runPurpose === runPurpose.enum.member_session;
    return makeEvent({
      kind: "evidence",
      at: row.at,
      label: isMail ? "Order email" : evidenceRouteLabel(row.route),
      actor: isMail ? null : row.route === "pi_browser_read" ? "Pi" : row.actor,
      route: row.route,
      record: makeRef("email", row.emailId, row.emailShortcode),
      run: isSession ? null : makeRef("run", row.runId, row.runShortcode),
      visible: row.visible,
      ids: compact([
        row.observationId,
        row.emailId,
        isSession ? null : row.runId,
      ]),
      follows: compact([row.parentRunId, row.predecessorRunId]),
      source: "evidence",
      observationId: row.observationId,
    });
  });
}

async function readSettlementEvents(
  db: Database,
  root: TraceRoot,
  createAt: string | null,
): Promise<TraceEvent[]> {
  if (root.entity !== "purchase" && root.entity !== "financialTransaction") {
    return [];
  }
  const importJoin = sql`
    LEFT JOIN "SourceTransactionRecord" occ
      ON occ."acceptedTransactionId" = ft.id AND occ.id = occ."eventId" AND occ."retiredAt" IS NULL
    LEFT JOIN "SourceTransactionRecord" sel
      ON sel.id = coalesce(occ."currentObservationId", occ.id) AND ${notDeleted("sel")}
    LEFT JOIN "TransactionImport" imp
      ON imp.id = coalesce(
        sel."batchId",
        (SELECT tir."importId" FROM "TransactionImportRecord" tir
         WHERE tir."statementRowId" = sel.id ORDER BY tir."createdAt" ASC LIMIT 1)
      ) AND ${notDeleted("imp")}`;
  const columns = sql`
    ft.id::text AS "transactionId", ft.shortcode AS "transactionShortcode",
    ${isoTimestampSql(sql`sel."createdAt"`)} AS "observedAt",
    imp.id::text AS "importId", imp.shortcode AS "importShortcode", imp.source AS "importSource",
    ${isoTimestampSql(sql`coalesce(imp."observedAt", imp."createdAt")`)} AS "importedAt"`;
  const query =
    root.entity === "purchase"
      ? sql`SELECT ${columns}, ${isoTimestampSql(sql`fa."createdAt"`)} AS "allocatedAt"
          FROM "FinancialTransactionAllocation" fa
          JOIN "FinancialTransaction" ft ON ft.id = fa."transactionId" AND ${notDeleted("ft")}
          ${importJoin}
          WHERE fa."purchaseId" = ${root.id}::uuid AND ${notDeleted("fa")}
          ORDER BY fa."createdAt" DESC, ft.shortcode ASC, fa.id ASC, occ.id ASC LIMIT 30`
      : sql`SELECT ${columns}, NULL::text AS "allocatedAt"
          FROM "FinancialTransaction" ft ${importJoin}
          WHERE ft.id = ${root.id}::uuid AND ${notDeleted("ft")}`;

  const rows = await reportRows(db, settlementRowSchema, query);
  const events: TraceEvent[] = [];
  for (const row of rows) {
    const statementAt = row.importedAt ?? row.observedAt;
    const importLabel = sourceDisplayLabel(row.importSource);
    if (
      statementAt &&
      (root.entity === "financialTransaction" ||
        (createAt !== null && statementAt < createAt))
    ) {
      events.push(
        makeEvent({
          kind: "evidence",
          at: statementAt,
          label: importLabel ? `${importLabel} statement` : "Bank statement",
          record: makeRef(
            "transactionImport",
            row.importId,
            row.importShortcode,
          ),
          visible: true,
          ids: compact([row.transactionId, row.importId]),
          source: "evidence",
        }),
      );
    }
    if (
      root.entity === "purchase" &&
      row.transactionId &&
      row.transactionShortcode &&
      row.allocatedAt
    ) {
      events.push(
        makeEvent({
          kind: "settlement",
          at: row.allocatedAt,
          label: "Bank charge matched",
          reason: importLabel,
          record: makeRef(
            "financialTransaction",
            row.transactionId,
            row.transactionShortcode,
          ),
          visible: true,
          ids: [row.transactionId],
          source: "settlement",
        }),
      );
    }
  }
  return events;
}

function repairReceiptChanges(
  entity: ShortcodeEntity,
  receipt: Awaited<
    ReturnType<typeof readRepairWriteHistory>
  >[number]["receipt"],
  columnToField: ReadonlyMap<string, string>,
): Record<string, TraceChange> {
  const changes: Record<string, TraceChange> = {};
  if (
    entity === "purchase" &&
    receipt.kind === "save_order_page" &&
    receipt.undo.after?.orderId !== undefined &&
    receipt.undo.before?.orderId !== receipt.undo.after.orderId
  ) {
    changes.orderId = {
      from: receipt.undo.before?.orderId,
      to: receipt.undo.after.orderId,
    };
  }
  if (
    entity === "expense" &&
    (receipt.kind === "fill_from_billing" || receipt.kind === "link_products")
  ) {
    const before = receipt.undo.before as Record<string, unknown> | undefined;
    for (const [key, to] of Object.entries(receipt.undo.after ?? {})) {
      // A receipt snapshots its fields; one it left alone is not a change.
      if (to !== undefined && (before?.[key] ?? null) !== to) {
        changes[columnToField.get(key) ?? key] = { from: before?.[key], to };
      }
    }
  }
  return changes;
}

async function readReceiptEvents(
  db: Database,
  root: TraceRoot,
  purchaseId: PurchaseId,
  member: LedgerPartyId | null,
): Promise<TraceEvent[]> {
  const [rawItemizations, rawRepairs] = await Promise.all([
    readItemizations(db, purchaseId, { includeAbsorbed: true }),
    readRepairWriteHistory(db, purchaseId, { includeAbsorbed: true }),
  ]);
  const itemizations =
    root.entity === "expense"
      ? rawItemizations.filter((entry) =>
          entry.receipt.createdExpenseIds.includes(root.id),
        )
      : rawItemizations;
  const repairs =
    root.entity === "expense"
      ? rawRepairs.filter((entry) => entry.receipt.line?.expenseId === root.id)
      : rawRepairs;

  const columnToField = columnToFieldMap(root.entity);
  const receipts = [
    ...itemizations.map((entry) => ({
      ...entry,
      isBillingFill: false,
      purchaseShortcode: null,
      label: "Added items",
      undoLabel: "Itemization undone",
      receiptRef: entry.receipt.receiptRef,
      runId: entry.receipt.runId,
      commandId: entry.receipt.commandId,
      model: entry.receipt.claimModel,
      observationId: entry.receipt.observationId,
      mailEmailId: entry.receipt.mail?.emailId ?? null,
      changes: {} as Record<string, TraceChange>,
      createdRoot: root.entity === "expense",
    })),
    ...repairs.map((entry) => ({
      ...entry,
      isBillingFill: entry.receipt.kind === "fill_from_billing",
      purchaseShortcode: entry.receipt.undo.purchaseShortcode ?? null,
      label: REPAIR_VERB[entry.receipt.kind],
      undoLabel: "Repair undone",
      receiptRef: entry.receipt.receiptRef,
      runId: entry.receipt.runId,
      commandId: entry.receipt.commandId,
      model: entry.receipt.model,
      observationId: null as string | null,
      mailEmailId: null as string | null,
      changes: repairReceiptChanges(root.entity, entry.receipt, columnToField),
      createdRoot: false,
    })),
  ];
  if (!receipts.length) return [];

  const metaRows = await reportRows(
    db,
    receiptMetaRowSchema,
    sql`SELECT x."receiptRef",
        ((${runVisibleSql(member)} OR (x."runId" IS NULL AND ${partyMatchesSql(sql`source."ledgerPartyId"`, member)}))
          AND (x."commandId" IS NULL OR ${partyMatchesSql(sql`c."ledgerPartyId"`, member)})
          AND (x."mailEmailId" IS NULL OR (${notDeleted("em")} AND ${partyMatchesSql(sql`em."ledgerPartyId"`, member)}))) AS visible,
        r.shortcode AS "runShortcode", r.purpose AS "runPurpose", r."actorName" AS "runActor",
        r.cause, r.trigger, r."parentRunId"::text AS "parentRunId",
        r."predecessorRunId"::text AS "predecessorRunId", coalesce(r.input ? 'admission', false) AS "hasAdmission",
        r.input->'admission'->>'confirmationEmailId' AS "admissionEmailId",
        CASE WHEN adm.id IS NOT NULL AND ${notDeleted("adm")} AND ${partyMatchesSql(sql`adm."ledgerPartyId"`, member)}
          THEN adm.shortcode END AS "admissionEmailShortcode",
        c."piTaskId", em.shortcode AS "mailShortcode", au.name AS "actorName", uu.name AS "undoActorName",
        EXISTS (SELECT 1 FROM "RunOperation" reading
          WHERE reading."runId" = x."runId" AND reading.kind = ${BILLING_READING}
            AND reading."operationId" = ${BILLING_READING_PREFIX} || x."purchaseShortcode") AS "hasBillingReading"
      FROM jsonb_to_recordset(${JSON.stringify(
        receipts.map((item) => ({
          receiptRef: item.receiptRef,
          runId: item.runId,
          commandId: item.commandId,
          mailEmailId: item.mailEmailId,
          observationId: item.runId === null ? item.observationId : null,
          actorId: item.actorId,
          undoActorId: item.undoneBy,
          purchaseShortcode: item.purchaseShortcode,
        })),
      )}::jsonb) AS x("receiptRef" text, "runId" uuid, "commandId" uuid,
        "mailEmailId" uuid, "observationId" uuid, "actorId" text, "undoActorId" text, "purchaseShortcode" text)
      LEFT JOIN "Run" r ON r.id = x."runId"
      LEFT JOIN "BrowserAgentCommand" c ON c.id = x."commandId"
      LEFT JOIN "Email" em ON em.id = x."mailEmailId"
      LEFT JOIN "SourceOrderObservation" source ON source.id = x."observationId" AND x."runId" IS NULL
      LEFT JOIN "Email" adm ON adm.id = CASE
        WHEN (r.input->'admission'->>'confirmationEmailId') ~* ${UUID_SQL_PATTERN}
        THEN (r.input->'admission'->>'confirmationEmailId')::uuid
      END
      LEFT JOIN "user" au ON au.id = x."actorId"
      LEFT JOIN "user" uu ON uu.id = x."undoActorId"`,
  );
  const metaByRef = new Map(metaRows.map((row) => [row.receiptRef, row]));

  const events: TraceEvent[] = [];
  for (const item of receipts) {
    const meta = metaByRef.get(item.receiptRef);
    const isSession = meta?.runPurpose === runPurpose.enum.member_session;
    const pageRoute = pageRouteOf(meta?.piTaskId ?? null);
    const readByPi = pageRoute === "pi_browser_read";
    // Pi cites the row, and a second reading of it is on file. Before there was
    // one, Cubby found the row itself, whoever had the page read.
    const isCited = item.isBillingFill && meta?.hasBillingReading === true;
    const route = item.isBillingFill && !isCited && readByPi ? null : pageRoute;
    // The member can supply the page while Pi writes the items.
    const writtenByPi = item.actorId?.startsWith(`pi:${item.runId}:`) === true;
    const byPi = item.isBillingFill
      ? isCited && writtenByPi
      : writtenByPi || (item.commandId ? readByPi : Boolean(item.model));
    const visible = meta?.visible ?? false;
    const mailRecord = makeRef("email", item.mailEmailId, meta?.mailShortcode);
    const admissionRecord = !item.isBillingFill
      ? makeRef("email", meta?.admissionEmailId, meta?.admissionEmailShortcode)
      : null;

    events.push(
      makeEvent({
        kind: "update",
        at: item.at.toISOString(),
        label: item.label,
        actor: byPi ? "Pi" : (meta?.actorName ?? meta?.runActor ?? null),
        route,
        reason: formatReceiptReason(meta, item.isBillingFill),
        record: mailRecord ?? admissionRecord,
        run: isSession ? null : makeRef("run", item.runId, meta?.runShortcode),
        visible,
        changes: item.changes,
        ids: compact([
          item.receiptRef,
          isSession ? null : item.runId,
          item.observationId,
        ]),
        follows: compact([
          meta?.parentRunId,
          meta?.predecessorRunId,
          item.observationId,
          item.mailEmailId,
          item.isBillingFill ? null : meta?.admissionEmailId,
        ]),
        source: "receipt",
        receiptRef: item.receiptRef,
        consumedObservationId: item.commandId ? item.observationId : null,
        createdRoot: item.createdRoot,
      }),
    );
    if (item.undone && item.undoneAt) {
      events.push(
        makeEvent({
          kind: "undo",
          at: item.undoneAt.toISOString(),
          label: item.undoLabel,
          actor: meta?.undoActorName ?? null,
          visible,
          follows: [item.receiptRef],
          source: "receipt",
        }),
      );
    }
  }
  return events;
}

/**
 * Bounded indexed reads feeding the pure hop assembler for one record.
 * Constant statement count per entity kind.
 */
export async function readRecordTraceInputs(
  db: Database,
  root: TraceRoot,
  member: LedgerPartyId | null,
) {
  const [auditResult, rootResult] = await Promise.all([
    readAuditEvents(db, root, member),
    readRootRecord(db, root, member),
  ]);
  if (!rootResult) return { events: [], rootRow: {}, auditsTruncated: false };
  const purchaseId: PurchaseId | null =
    root.entity === "purchase"
      ? parseEntityId("purchase", root.id)
      : root.entity === "expense" && rootResult.purchaseId
        ? parseEntityId("purchase", rootResult.purchaseId)
        : null;

  const [orderEvents, settlementEvents, receiptEvents] = await Promise.all([
    purchaseId
      ? readOrderEvidenceEvents(db, root, purchaseId, member)
      : Promise.resolve([]),
    readSettlementEvents(db, root, auditResult.createAt),
    purchaseId
      ? readReceiptEvents(db, root, purchaseId, member)
      : Promise.resolve([]),
  ]);

  return {
    events: [
      ...auditResult.events,
      ...orderEvents,
      ...settlementEvents,
      ...receiptEvents,
    ],
    rootRow: rootResult.row,
    auditsTruncated: auditResult.truncated,
  };
}
