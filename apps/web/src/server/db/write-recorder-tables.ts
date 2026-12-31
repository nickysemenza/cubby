/**
 * Exhaustive classification of every Drizzle `pgTable` for the transaction-scoped
 * write recorder. Every table in `drizzleSchema` must appear here once so
 * adding a new table fails unit checks and DDL generation until classified.
 *
 * Categories:
 * - `recorded`: source-of-truth tables whose row writes are captured when
 *   `cubby.write_receipt` is set and reversed on undo.
 * - `derived`: projections, read snapshots, search/embedding tables, caches,
 *   and derived-write bookkeeping. Recomputed by derived drains or triggers.
 * - `append-only`: immutable audit, decision, delta, event, observation, and
 *   receipt logs. Never deleted on undo; `Decision` is additionally recorded
 *   so undo appends compensating rows restoring earlier effective choices and
 *   physically reverses scope rekey updates.
 * - `operational`: auth/OAuth, device/push registrations, browser companion
 *   control/grants, sync cursors, background execution tables, and the write
 *   recorder's own receipt storage.
 */
import { isTable } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";

import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { drizzleSchema } from "~/server/db/drizzle-schema";

export type WriteRecorderTableClass =
  | "recorded"
  | "derived"
  | "append-only"
  | "operational";

export const WRITE_RECORDER_TABLE_CLASSIFICATION: Readonly<
  Record<string, WriteRecorderTableClass>
> = {
  // Auth / OAuth (operational)
  account: "operational",
  apikey: "operational",
  jwks: "operational",
  oauth_access_token: "operational",
  oauth_client: "operational",
  oauth_client_assertion: "operational",
  oauth_client_resource: "operational",
  oauth_consent: "operational",
  oauth_refresh_token: "operational",
  oauth_resource: "operational",
  passkey: "operational",
  session: "operational",
  user: "operational",
  verification: "operational",

  // Derived projections, snapshots, caches, and derived-write bookkeeping
  AiAnalysis: "derived",
  AiUsageDailyRollup: "derived",
  CatalogDeltaState: "derived",
  CoachingDailyState: "derived",
  DecisionCurrentState: "derived",
  DerivedDirtyTarget: "derived",
  DerivedDrain: "derived",
  DerivedWriteReceipt: "derived",
  DerivedWriteReceiptSettlement: "derived",
  DerivedWriteReceiptTarget: "derived",
  EmailPurchaseLink: "derived",
  EmailTrackingRef: "derived",
  EntityKindCount: "derived",
  ExpenseContribution: "derived",
  ExpenseReadSnapshot: "derived",
  ExpenseShare: "derived",
  HealthDay: "derived",
  ImageDerivative: "derived",
  IngredientReadSnapshot: "derived",
  InventoryReadSnapshot: "derived",
  LocationReadSnapshot: "derived",
  ObservabilitySnapshot: "derived",
  ProductCatalogEntry: "derived",
  ProductCatalogLookup: "derived",
  ProductConversionCoverage: "derived",
  ProductCoverLookup: "derived",
  ProductReadSnapshot: "derived",
  ProjectReadSnapshot: "derived",
  PurchaseReadSnapshot: "derived",
  QualitySnapshot: "derived",
  SearchDocument: "derived",
  ShipmentReadSnapshot: "derived",
  ShipmentTrackingKey: "derived",
  UpcLookupCache: "derived",
  VendorReadSnapshot: "derived",

  // Append-only logs, decisions, deltas, observations, and receipts
  AiUsage: "append-only",
  Answer: "append-only",
  AuditLog: "append-only",
  Decision: "append-only",
  DeviceAlertDelivery: "append-only",
  EmailCandidateObservation: "append-only",
  EmailClassificationObservation: "append-only",
  EmailRetrievalFailure: "append-only",
  EntityKindCountDelta: "append-only",
  GoogleCalendarSyncReceipt: "append-only",
  HealthArchiveDeletion: "append-only",
  HealthArchiveFailure: "append-only",
  HealthReadingTombstone: "append-only",
  ImageProcessingEvent: "append-only",
  InventoryShelfWriteReceipt: "append-only",
  MailHandlingReceipt: "append-only",
  MessageIntakeReceipt: "append-only",
  ParcelSyncReceipt: "append-only",
  RunControlEvent: "append-only",
  ShopSyncWindowReceipt: "append-only",

  // Operational control, queue, sync, device, and write-recorder storage tables
  BrowserAgentCommand: "operational",
  BrowserCompanionGrant: "operational",
  BrowserMediaReservation: "operational",
  CoachingReplayState: "operational",
  DeliveryLiveActivityRegistration: "operational",
  DeviceInstall: "operational",
  DeviceMachineKey: "operational",
  GoogleCalendarSync: "operational",
  HealthConnection: "operational",
  HealthCoverage: "operational",
  ImageProcessingJob: "operational",
  ImageProcessingOrphan: "operational",
  ImageProcessingSubmission: "operational",
  ImageProcessingSubmissionJob: "operational",
  MailboxCursor: "operational",
  MailboxMessage: "operational",
  RunOperation: "operational",
  RunPushRegistration: "operational",
  WriteReceipt: "operational",
  WriteReceiptEntry: "operational",

  // Recorded source-of-truth tables
  AppSettings: "recorded",
  Artist: "recorded",
  BrowserOrderLocator: "recorded",
  BrowserProductEvidence: "recorded",
  BrowserRepairProposal: "recorded",
  CatalogTable: "recorded",
  CoachingCheckIn: "recorded",
  CoachingDayReview: "recorded",
  CoachingDiaryDay: "recorded",
  CoachingHistoryBatch: "recorded",
  CoachingHistoryRecord: "recorded",
  CoachingProgram: "recorded",
  Color: "recorded",
  Cookbook: "recorded",
  DataException: "recorded",
  Device: "recorded",
  Email: "recorded",
  Entity: "recorded",
  EntityAttachment: "recorded",
  EntityExternalId: "recorded",
  EntityHiddenImage: "recorded",
  EntityImagePreference: "recorded",
  EntityLink: "recorded",
  ExchangeRate: "recorded",
  Expense: "recorded",
  ExpenseAttribution: "recorded",
  ExternalSource: "recorded",
  FinancialAccount: "recorded",
  FinancialEvidenceAlias: "recorded",
  FinancialTransaction: "recorded",
  FinancialTransactionAllocation: "recorded",
  GardenEntry: "recorded",
  GoogleCalendarEvent: "recorded",
  GoogleCalendarOccurrence: "recorded",
  GoogleCalendarSource: "recorded",
  HealthArchiveSegment: "recorded",
  HealthOrigin: "recorded",
  HealthReading: "recorded",
  HealthReadingPart: "recorded",
  HealthStream: "recorded",
  Image: "recorded",
  ImageSighting: "recorded",
  ImageSubject: "recorded",
  ImportPreparedLine: "recorded",
  ImportPreparedOrder: "recorded",
  ImportSourceClaim: "recorded",
  ImportSourceOrder: "recorded",
  ImportSourceProduct: "recorded",
  Ingredient: "recorded",
  InventoryEntry: "recorded",
  InventorySet: "recorded",
  InventoryStockCare: "recorded",
  InventoryTagTask: "recorded",
  LedgerParty: "recorded",
  LedgerSourceClaim: "recorded",
  LedgerTransfer: "recorded",
  Location: "recorded",
  Meal: "recorded",
  MealFoodEntry: "recorded",
  MealRecipe: "recorded",
  MealRecipePortion: "recorded",
  NeedsYouQuestion: "recorded",
  OrderMail: "recorded",
  OrderMailAttachment: "recorded",
  OrderMailEvent: "recorded",
  Outing: "recorded",
  OutingAttendance: "recorded",
  OutingSet: "recorded",
  OutingSetArtist: "recorded",
  OutingSetAttendance: "recorded",
  PhotoGroupProposal: "recorded",
  PhotoInventoryEvidence: "recorded",
  PhotoRunImage: "recorded",
  Place: "recorded",
  Plant: "recorded",
  Planting: "recorded",
  Price: "recorded",
  Product: "recorded",
  ProductCategory: "recorded",
  ProductExperience: "recorded",
  ProductExperienceParticipant: "recorded",
  ProductFit: "recorded",
  ProductUnitMapping: "recorded",
  ProductUse: "recorded",
  Project: "recorded",
  ProjectReportDraft: "recorded",
  Purchase: "recorded",
  PurchasePaymentEvidence: "recorded",
  RankingComparison: "recorded",
  Recipe: "recorded",
  RecipeSection: "recorded",
  RecipeSectionIngredient: "recorded",
  RecipeSectionIngredientOption: "recorded",
  Run: "recorded",
  RunStep: "recorded",
  Shipment: "recorded",
  ShipmentItem: "recorded",
  ShipmentObservation: "recorded",
  ShipmentObservationCapture: "recorded",
  ShipmentSourceCapture: "recorded",
  ShipmentSourcePackage: "recorded",
  ShipmentTrackingLink: "recorded",
  ShipmentTrackingRegistration: "recorded",
  ShopOrder: "recorded",
  SourceOrderObservation: "recorded",
  SourceTransactionRecord: "recorded",
  SpendingCategory: "recorded",
  Task: "recorded",
  TransactionImport: "recorded",
  TransactionImportRecord: "recorded",
  UtilityBill: "recorded",
  UtilityDay: "recorded",
  Vendor: "recorded",
  VendorAccount: "recorded",
  WishlistItem: "recorded",
};

/**
 * Append-only tables that still carry a write-recorder trigger (`AFTER INSERT
 * OR UPDATE`) so undo can append compensating rows restoring earlier effective
 * state and physically reverse scope-rekey updates.
 */
const APPEND_ONLY_RECORDED_TABLES = ["Decision"] as const;

/** Tables without a Postgres PRIMARY KEY constraint that have a canonical unique key. */
const LOGICAL_PRIMARY_KEY_COLUMNS: Readonly<Record<string, readonly string[]>> =
  {
    TransactionImportRecord: ["importId", "statementRowId"],
  };

/** Receipt tables owned by the write recorder itself (excluded from user-table diffs). */
export const WRITE_RECORDER_INTERNAL_TABLES = [
  "WriteReceipt",
  "WriteReceiptEntry",
] as const;

export type RecordedWriteTable = {
  readonly table: string;
  readonly pkColumns: readonly string[];
  readonly mode: "recorded" | "append-only";
};

function schemaTables(): Map<string, PgTable> {
  const byName = new Map<string, PgTable>();
  for (const value of Object.values(drizzleSchema)) {
    if (!isTable(value)) continue;
    const cfg = getTableConfig(value);
    byName.set(cfg.name, value);
  }
  return byName;
}

function primaryKeyColumnsFor(table: PgTable, tableName: string): string[] {
  const logical = LOGICAL_PRIMARY_KEY_COLUMNS[tableName];
  if (logical) return [...logical];
  const cfg = getTableConfig(table);
  if (cfg.primaryKeys.length > 0) {
    return cfg.primaryKeys[0]!.columns.map((col) => col.name);
  }
  return cfg.columns.filter((col) => col.primary).map((col) => col.name);
}

/** Verify every `pgTable` in `drizzleSchema` is classified once with no stale keys. */
export function assertAllSchemaTablesClassified(): void {
  const tables = schemaTables();
  const missing: string[] = [];
  for (const name of tables.keys()) {
    if (!Object.hasOwn(WRITE_RECORDER_TABLE_CLASSIFICATION, name)) {
      missing.push(name);
    }
  }
  const stale: string[] = [];
  for (const name of Object.keys(WRITE_RECORDER_TABLE_CLASSIFICATION)) {
    if (!tables.has(name)) {
      stale.push(name);
    }
  }
  if (missing.length || stale.length) {
    const parts: string[] = [];
    if (missing.length) {
      parts.push(`Unclassified pgTables: ${missing.sort().join(", ")}`);
    }
    if (stale.length) {
      parts.push(`Unknown classified tables: ${stale.sort().join(", ")}`);
    }
    throw new Error(parts.join("; "));
  }
}

export function writeRecorderTableClassification(
  tableName: string,
): WriteRecorderTableClass | "internal" | undefined {
  if (
    (WRITE_RECORDER_INTERNAL_TABLES as readonly string[]).includes(tableName)
  ) {
    return "internal";
  }
  return Object.hasOwn(WRITE_RECORDER_TABLE_CLASSIFICATION, tableName)
    ? WRITE_RECORDER_TABLE_CLASSIFICATION[tableName]
    : undefined;
}

let cachedRecorded: readonly RecordedWriteTable[] | undefined;
let cachedTriggered: readonly RecordedWriteTable[] | undefined;

/** Every `recorded` table sorted by SQL name, with its primary-key columns. */
export function recordedWriteTables(): readonly RecordedWriteTable[] {
  if (cachedRecorded) return cachedRecorded;
  assertAllSchemaTablesClassified();
  const tables = schemaTables();
  const recorded: RecordedWriteTable[] = [];
  for (const [name, table] of [...tables.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (WRITE_RECORDER_TABLE_CLASSIFICATION[name] !== "recorded") continue;
    const pkColumns = primaryKeyColumnsFor(table, name);
    if (pkColumns.length === 0) {
      throw new Error(
        `Recorded table "${name}" has no PRIMARY KEY or logical primary key columns.`,
      );
    }
    recorded.push({ table: name, pkColumns, mode: "recorded" });
  }
  cachedRecorded = recorded;
  return recorded;
}

/**
 * Every table that carries a write-recorder trigger (`recorded` tables plus
 * `APPEND_ONLY_RECORDED_TABLES`), sorted by SQL name.
 */
export function allTriggeredWriteTables(): readonly RecordedWriteTable[] {
  if (cachedTriggered) return cachedTriggered;
  assertAllSchemaTablesClassified();
  const tables = schemaTables();
  const appendOnlySet = new Set<string>(APPEND_ONLY_RECORDED_TABLES);
  const triggered: RecordedWriteTable[] = [];
  for (const [name, table] of [...tables.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const cls = WRITE_RECORDER_TABLE_CLASSIFICATION[name];
    const mode =
      cls === "recorded"
        ? "recorded"
        : cls === "append-only" && appendOnlySet.has(name)
          ? "append-only"
          : null;
    if (!mode) continue;
    const pkColumns = primaryKeyColumnsFor(table, name);
    if (pkColumns.length === 0) {
      throw new Error(
        `Triggered table "${name}" has no PRIMARY KEY or logical primary key columns.`,
      );
    }
    triggered.push({ table: name, pkColumns, mode });
  }
  cachedTriggered = triggered;
  return triggered;
}

/**
 * Columns ignored when comparing a live row against a receipt's `after` image
 * on undo: `updatedAt` plus every declared `recordSource` derived column.
 */
export function writeRecorderIgnoredColumnsByTable(): ReadonlyMap<
  string,
  ReadonlySet<string>
> {
  const ignored = new Map<string, Set<string>>();
  for (const decl of entityStoredDerivedDeclarations()) {
    if (!decl.recordSource) continue;
    const cols = ignored.get(decl.table) ?? new Set<string>();
    cols.add(decl.recordSource.value);
    cols.add(decl.recordSource.computedAt);
    if (decl.recordSource.freshAt) cols.add(decl.recordSource.freshAt);
    ignored.set(decl.table, cols);
  }
  return ignored;
}
