/**
 * Exhaustive classification and unified metadata roster for every Drizzle
 * `pgTable` used by the transaction-scoped write recorder.
 */
import { isTable } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";

import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { drizzleSchema } from "~/server/db/drizzle-schema";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";

export type WriteRecorderTableClass =
  | "recorded"
  | "derived"
  | "append-only"
  | "operational";

const TABLE_GROUPS: Readonly<
  Record<WriteRecorderTableClass, readonly string[]>
> = {
  operational: [
    "account",
    "apikey",
    "jwks",
    "oauth_access_token",
    "oauth_client",
    "oauth_client_assertion",
    "oauth_client_resource",
    "oauth_consent",
    "oauth_refresh_token",
    "oauth_resource",
    "passkey",
    "session",
    "user",
    "verification",
    "BrowserAgentCommand",
    "BrowserCompanionGrant",
    "BrowserMediaReservation",
    "CoachingReplayState",
    "DeliveryLiveActivityRegistration",
    "DeviceInstall",
    "DeviceMachineKey",
    "GoogleCalendarSync",
    "HealthConnection",
    "HealthCoverage",
    "ImageProcessingJob",
    "ImageProcessingOrphan",
    "ImageProcessingSubmission",
    "ImageProcessingSubmissionJob",
    "MailboxCursor",
    "MailboxMessage",
    "RunOperation",
    "RunPushRegistration",
    "WriteReceipt",
    "WriteReceiptEntry",
  ],
  derived: [
    "AiAnalysis",
    "AiUsageDailyRollup",
    "CatalogDeltaState",
    "CoachingDailyState",
    "DecisionCurrentState",
    "DerivedDirtyTarget",
    "DerivedDrain",
    "DerivedWriteReceipt",
    "DerivedWriteReceiptSettlement",
    "DerivedWriteReceiptTarget",
    "EmailPurchaseLink",
    "EmailTrackingRef",
    "EntityKindCount",
    "ExpenseContribution",
    "ExpenseReadSnapshot",
    "ExpenseShare",
    "GoalProgressDay",
    "HealthDay",
    "ImageDerivative",
    "IngredientReadSnapshot",
    "InventoryReadSnapshot",
    "LocationReadSnapshot",
    "ObservabilitySnapshot",
    "ProductCatalogEntry",
    "ProductCatalogLookup",
    "ProductConversionCoverage",
    "ProductCoverLookup",
    "ProductReadSnapshot",
    "ProjectReadSnapshot",
    "PurchaseReadSnapshot",
    "QualitySnapshot",
    "SearchDocument",
    "ShipmentReadSnapshot",
    "ShipmentTrackingKey",
    "UpcLookupCache",
    "VendorReadSnapshot",
  ],
  "append-only": [
    "AiUsage",
    "Answer",
    "AuditLog",
    "Decision",
    "DeviceAlertDelivery",
    "EmailCandidateObservation",
    "EmailClassificationObservation",
    "EmailRetrievalFailure",
    "EntityKindCountDelta",
    "GoogleCalendarSyncReceipt",
    "HealthArchiveDeletion",
    "HealthArchiveFailure",
    "HealthReadingTombstone",
    "ImageProcessingEvent",
    "InventoryShelfWriteReceipt",
    "MailHandlingReceipt",
    "MessageIntakeReceipt",
    "ParcelSyncReceipt",
    "RunControlEvent",
    "ShopSyncWindowReceipt",
  ],
  recorded: [
    "AppSettings",
    "Artist",
    "BrowserOrderLocator",
    "BrowserProductEvidence",
    "BrowserRepairProposal",
    "CatalogTable",
    "CoachingCheckIn",
    "CoachingDayReview",
    "CoachingDiaryDay",
    "CoachingHistoryBatch",
    "CoachingHistoryRecord",
    "CoachingProgram",
    "Color",
    "Cookbook",
    "DataException",
    "Device",
    "Email",
    "Entity",
    "EntityAttachment",
    "EntityExternalId",
    "EntityHiddenImage",
    "EntityImagePreference",
    "EntityLink",
    "ExchangeRate",
    "Expense",
    "ExpenseAttribution",
    "ExternalSource",
    "FinancialAccount",
    "FinancialEvidenceAlias",
    "FinancialTransaction",
    "FinancialTransactionAllocation",
    "GardenEntry",
    "GoogleCalendarEvent",
    "GoogleCalendarOccurrence",
    "GoogleCalendarSource",
    "HealthArchiveSegment",
    "HealthOrigin",
    "HealthReading",
    "HealthReadingPart",
    "HealthStream",
    "Image",
    "ImageSighting",
    "ImageSubject",
    "ImportPreparedLine",
    "ImportPreparedOrder",
    "ImportSourceClaim",
    "ImportSourceOrder",
    "ImportSourceProduct",
    "Ingredient",
    "InventoryEntry",
    "InventorySet",
    "InventoryStockCare",
    "InventoryTagTask",
    "LedgerParty",
    "LedgerSourceClaim",
    "LedgerTransfer",
    "Location",
    "Meal",
    "MealFoodEntry",
    "MealRecipe",
    "MealRecipePortion",
    "NeedsYouQuestion",
    "OrderMail",
    "OrderMailAttachment",
    "OrderMailEvent",
    "Outing",
    "OutingAttendance",
    "OutingSet",
    "OutingSetArtist",
    "OutingSetAttendance",
    "PhotoGroupProposal",
    "PhotoInventoryEvidence",
    "PhotoRunImage",
    "Place",
    "Plant",
    "Planting",
    "Price",
    "Product",
    "ProductCategory",
    "ProductExperience",
    "ProductExperienceParticipant",
    "ProductFit",
    "ProductUnitMapping",
    "ProductUse",
    "Project",
    "ProjectReportDraft",
    "Purchase",
    "PurchasePaymentEvidence",
    "RankingComparison",
    "Recipe",
    "RecipeSection",
    "RecipeSectionIngredient",
    "RecipeSectionIngredientOption",
    "Run",
    "RunStep",
    "Shipment",
    "ShipmentItem",
    "ShipmentObservation",
    "ShipmentObservationCapture",
    "ShipmentSourceCapture",
    "ShipmentSourcePackage",
    "ShipmentTrackingLink",
    "ShipmentTrackingRegistration",
    "ShopOrder",
    "SourceOrderObservation",
    "SourceTransactionRecord",
    "SpendingCategory",
    "Task",
    "TransactionImport",
    "TransactionImportRecord",
    "UtilityBill",
    "UtilityDay",
    "Vendor",
    "VendorAccount",
    "WishlistItem",
  ],
};

export const WRITE_RECORDER_TABLE_CLASSIFICATION: Readonly<
  Record<string, WriteRecorderTableClass>
> = Object.fromEntries(
  (
    Object.entries(TABLE_GROUPS) as [
      WriteRecorderTableClass,
      readonly string[],
    ][]
  ).flatMap(([cls, names]) => names.map((name) => [name, cls] as const)),
);

const APPEND_ONLY_RECORDED_TABLES = new Set<string>(["Decision"]);

const LOGICAL_PRIMARY_KEY_COLUMNS: Readonly<Record<string, readonly string[]>> =
  {
    TransactionImportRecord: ["importId", "statementRowId"],
  };

/** Routine freshness columns excluded from row checks, UPDATE restores, and reference digests. */
const FRESHNESS_COLUMNS_BY_TABLE: Readonly<Record<string, readonly string[]>> =
  {
    ShipmentTrackingLink: [
      "attemptCount",
      "lastCheckedAt",
      "lastDurationMs",
      "lastError",
      "nextCheckAt",
    ],
    ShopOrder: ["lastSyncedAt"],
    SourceTransactionRecord: ["lastObservedAt"],
  };

/** Freshness columns ignored ONLY in the reference digest (still checked & restored on recorded rows). */
const DIGEST_ONLY_FRESHNESS_COLUMNS_BY_TABLE: Readonly<
  Record<string, readonly string[]>
> = {
  BrowserOrderLocator: ["verifiedAt"],
};

type WriteRecorderColumnMeta = {
  readonly name: string;
  readonly sqlType: string;
  readonly isJson: boolean;
  readonly isJsonb: boolean;
};

export type RecordedWriteTable = {
  readonly table: string;
  readonly pkColumns: readonly string[];
  readonly jsonColumns: readonly string[];
  readonly mode: "recorded" | "append-only";
  readonly columns: readonly WriteRecorderColumnMeta[];
  readonly columnsByName: ReadonlyMap<string, WriteRecorderColumnMeta>;
  readonly fkParents: readonly string[];
  readonly fkInsertRank: number;
  readonly neverRestoreColumns: ReadonlySet<string>;
  readonly ignoredForCheck: ReadonlySet<string>;
  readonly ignoredForDigest: ReadonlySet<string>;
  readonly hasUpdatedAt: boolean;
  readonly hasDeletedAt: boolean;
};

const entityKindToTable = new Map<string, string>();
const tableToEntityKind = new Map<string, string>();
for (const [kind, tbl] of Object.entries(SHORTCODE_TABLE)) {
  const name = getTableConfig(tbl).name;
  entityKindToTable.set(kind, name);
  tableToEntityKind.set(name, kind);
}

export function tableNameForEntityKind(kind: string): string | null {
  return entityKindToTable.get(kind) ?? null;
}

export function entityKindForTableName(tableName: string): string | null {
  return tableToEntityKind.get(tableName) ?? null;
}

function schemaTables(): Map<string, PgTable> {
  const byName = new Map<string, PgTable>();
  for (const value of Object.values(drizzleSchema)) {
    if (!isTable(value)) continue;
    byName.set(getTableConfig(value).name, value);
  }
  return byName;
}

/** Verify every `pgTable` in `drizzleSchema` is classified once with no stale keys. */
export function assertAllSchemaTablesClassified(): void {
  const tables = schemaTables();
  const missing = [...tables.keys()]
    .filter((n) => !Object.hasOwn(WRITE_RECORDER_TABLE_CLASSIFICATION, n))
    .sort();
  const stale = Object.keys(WRITE_RECORDER_TABLE_CLASSIFICATION)
    .filter((n) => !tables.has(n))
    .sort();
  if (missing.length || stale.length) {
    throw new Error(
      [
        missing.length ? `Unclassified pgTables: ${missing.join(", ")}` : "",
        stale.length ? `Unknown classified tables: ${stale.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
}

function computeTopologicalRanks(
  names: readonly string[],
  parentsByTable: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
  const inDegree = new Map(names.map((n) => [n, 0]));
  const children = new Map(names.map((n) => [n, [] as string[]]));
  for (const name of names) {
    for (const parent of parentsByTable.get(name) ?? []) {
      if (!inDegree.has(parent) || parent === name) continue;
      inDegree.set(name, (inDegree.get(name) ?? 0) + 1);
      children.get(parent)!.push(name);
    }
  }
  const ready = names.filter((n) => inDegree.get(n) === 0).sort();
  const rank = new Map<string, number>();
  let next = 0;
  while (ready.length > 0) {
    const cur = ready.shift()!;
    rank.set(cur, next++);
    for (const child of children.get(cur) ?? []) {
      const deg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, deg);
      if (deg === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  for (const name of [...names].sort()) {
    if (!rank.has(name)) rank.set(name, next++);
  }
  return rank;
}

let cachedRoster: ReadonlyMap<string, RecordedWriteTable> | undefined;

/** Single authoritative write-recorder table roster with PKs, JSON cols, FK ranks, and column policy. */
export function writeRecorderTableRoster(): ReadonlyMap<
  string,
  RecordedWriteTable
> {
  if (cachedRoster) return cachedRoster;
  assertAllSchemaTablesClassified();
  const tables = schemaTables();

  const derivedByTable = new Map<string, Set<string>>();
  for (const decl of entityStoredDerivedDeclarations()) {
    if (!decl.recordSource) continue;
    const cols = derivedByTable.get(decl.table) ?? new Set<string>();
    cols.add(decl.recordSource.value);
    cols.add(decl.recordSource.computedAt);
    if (decl.recordSource.freshAt) cols.add(decl.recordSource.freshAt);
    derivedByTable.set(decl.table, cols);
  }

  const triggeredNames: string[] = [];
  const parentsByTable = new Map<string, string[]>();
  for (const name of [...tables.keys()].sort()) {
    const cls = WRITE_RECORDER_TABLE_CLASSIFICATION[name];
    if (
      cls !== "recorded" &&
      !(cls === "append-only" && APPEND_ONLY_RECORDED_TABLES.has(name))
    ) {
      continue;
    }
    triggeredNames.push(name);
    const parents = new Set<string>();
    for (const fk of getTableConfig(tables.get(name)!).foreignKeys) {
      const refName = getTableConfig(fk.reference().foreignTable).name;
      if (
        refName !== name &&
        WRITE_RECORDER_TABLE_CLASSIFICATION[refName] === "recorded"
      ) {
        parents.add(refName);
      }
    }
    parentsByTable.set(name, [...parents].sort());
  }

  const ranks = computeTopologicalRanks(triggeredNames, parentsByTable);
  const roster = new Map<string, RecordedWriteTable>();

  for (const name of triggeredNames) {
    const cfg = getTableConfig(tables.get(name)!);
    const mode =
      WRITE_RECORDER_TABLE_CLASSIFICATION[name] === "recorded"
        ? "recorded"
        : "append-only";
    const pkColumns = LOGICAL_PRIMARY_KEY_COLUMNS[name]
      ? [...LOGICAL_PRIMARY_KEY_COLUMNS[name]]
      : cfg.primaryKeys.length > 0
        ? cfg.primaryKeys[0]!.columns.map((c) => c.name)
        : cfg.columns.filter((c) => c.primary).map((c) => c.name);
    if (pkColumns.length === 0) {
      throw new Error(`Triggered table "${name}" has no primary key columns.`);
    }

    const columns: WriteRecorderColumnMeta[] = cfg.columns.map((c) => {
      const sqlType = c.getSQLType().toLowerCase();
      return {
        name: c.name,
        sqlType,
        isJson: sqlType === "json",
        isJsonb: sqlType === "jsonb",
      };
    });
    const columnsByName = new Map(columns.map((c) => [c.name, c]));
    const jsonColumns = columns
      .filter((c) => c.isJson || c.isJsonb)
      .map((c) => c.name)
      .sort((a, b) => a.localeCompare(b));

    const neverRestoreColumns = new Set<string>([
      ...(derivedByTable.get(name) ?? []),
      ...(FRESHNESS_COLUMNS_BY_TABLE[name] ?? []),
    ]);
    for (const col of neverRestoreColumns) {
      if (!columnsByName.has(col)) {
        throw new Error(
          `Write recorder column policy references unknown column "${name}"."${col}".`,
        );
      }
    }
    const hasUpdatedAt = columnsByName.has("updatedAt");
    const ignoredForCheck = new Set<string>(neverRestoreColumns);
    if (hasUpdatedAt) ignoredForCheck.add("updatedAt");
    const ignoredForDigest = new Set<string>([
      ...ignoredForCheck,
      ...(DIGEST_ONLY_FRESHNESS_COLUMNS_BY_TABLE[name] ?? []),
    ]);
    for (const col of ignoredForDigest) {
      if (!columnsByName.has(col)) {
        throw new Error(
          `Write recorder digest policy references unknown column "${name}"."${col}".`,
        );
      }
    }

    roster.set(name, {
      table: name,
      pkColumns,
      jsonColumns,
      mode,
      columns,
      columnsByName,
      fkParents: parentsByTable.get(name) ?? [],
      fkInsertRank: ranks.get(name) ?? 0,
      neverRestoreColumns,
      ignoredForCheck,
      ignoredForDigest,
      hasUpdatedAt,
      hasDeletedAt: columnsByName.has("deletedAt"),
    });
  }

  cachedRoster = roster;
  return roster;
}

export function allTriggeredWriteTables(): readonly RecordedWriteTable[] {
  return [...writeRecorderTableRoster().values()];
}
