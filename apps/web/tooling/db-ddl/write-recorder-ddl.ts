import {
  allTriggeredWriteTables,
  type RecordedWriteTable,
} from "../../src/server/db/write-recorder-tables";

const textArray = (values: readonly string[]) =>
  `{${values.map((value) => `"${value}"`).join(",")}}`;

/**
 * Row-level AFTER trigger function invoked only when a transaction sets
 * `cubby.write_receipt` to a non-empty receipt UUID.
 *
 * - `INSERT`: stores `after = to_jsonb(NEW)`.
 * - `DELETE`: stores `before = to_jsonb(OLD)`.
 * - `UPDATE` with unchanged PK: stores ONLY changed columns in `before` and
 *   `after`, skipping no-op updates.
 * - `UPDATE` with changed PK: splits into `DELETE(old_pk)` + `INSERT(new_pk)`
 *   with full row images so per-row collapse stays sound.
 */
const writeRecorderFunctionDdl =
  () => `CREATE OR REPLACE FUNCTION cubby_write_record() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  receipt_id text := current_setting('cubby.write_receipt', true);
  pk_cols text[] := TG_ARGV[0]::text[];
  before_row jsonb;
  after_row jsonb;
  before_diff jsonb;
  after_diff jsonb;
  old_pk jsonb;
  new_pk jsonb;
  col text;
BEGIN
  IF receipt_id IS NULL OR receipt_id = '' THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'INSERT' THEN
    after_row := to_jsonb(NEW);
    new_pk := '{}'::jsonb;
    FOREACH col IN ARRAY pk_cols LOOP
      new_pk := new_pk || jsonb_build_object(col, after_row -> col);
    END LOOP;
    INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after")
    VALUES (receipt_id::uuid, TG_TABLE_NAME, new_pk, 'INSERT', NULL, after_row);
  ELSIF TG_OP = 'DELETE' THEN
    before_row := to_jsonb(OLD);
    old_pk := '{}'::jsonb;
    FOREACH col IN ARRAY pk_cols LOOP
      old_pk := old_pk || jsonb_build_object(col, before_row -> col);
    END LOOP;
    INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after")
    VALUES (receipt_id::uuid, TG_TABLE_NAME, old_pk, 'DELETE', before_row, NULL);
  ELSE
    before_row := to_jsonb(OLD);
    after_row := to_jsonb(NEW);
    IF before_row IS NOT DISTINCT FROM after_row THEN
      RETURN NULL;
    END IF;
    old_pk := '{}'::jsonb;
    new_pk := '{}'::jsonb;
    FOREACH col IN ARRAY pk_cols LOOP
      old_pk := old_pk || jsonb_build_object(col, before_row -> col);
      new_pk := new_pk || jsonb_build_object(col, after_row -> col);
    END LOOP;
    IF old_pk IS DISTINCT FROM new_pk THEN
      INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after")
      VALUES
        (receipt_id::uuid, TG_TABLE_NAME, old_pk, 'DELETE', before_row, NULL),
        (receipt_id::uuid, TG_TABLE_NAME, new_pk, 'INSERT', NULL, after_row);
    ELSE
      SELECT
        coalesce(jsonb_object_agg(k, before_row -> k), '{}'::jsonb),
        coalesce(jsonb_object_agg(k, after_row -> k), '{}'::jsonb)
      INTO before_diff, after_diff
      FROM (
        SELECT k FROM jsonb_object_keys(before_row) AS k
        UNION
        SELECT k FROM jsonb_object_keys(after_row) AS k
      ) keys(k)
      WHERE (before_row -> k) IS DISTINCT FROM (after_row -> k);
      IF before_diff = '{}'::jsonb THEN
        RETURN NULL;
      END IF;
      INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after")
      VALUES (receipt_id::uuid, TG_TABLE_NAME, new_pk, 'UPDATE', before_diff, after_diff);
    END IF;
  END IF;
  RETURN NULL;
END $$;`;

export const writeRecorderTriggerDdl = ({
  table,
  pkColumns,
  mode,
}: RecordedWriteTable): string => {
  const events =
    mode === "append-only"
      ? "AFTER INSERT OR UPDATE"
      : "AFTER INSERT OR UPDATE OR DELETE";
  return `CREATE OR REPLACE TRIGGER "${table}_write_record" ${events} ON "${table}" FOR EACH ROW WHEN (current_setting('cubby.write_receipt', true) <> '') EXECUTE FUNCTION cubby_write_record('${textArray(pkColumns)}');`;
};

/** All write-recorder triggers across every triggered table. */
function writeRecorderTriggersDdl(): string {
  return allTriggeredWriteTables().map(writeRecorderTriggerDdl).join("\n");
}

/** Drops every write-recorder trigger (used by interleaved overhead benchmarks). */
export function dropWriteRecorderTriggersDdl(): string {
  return allTriggeredWriteTables()
    .map(
      ({ table }) =>
        `DROP TRIGGER IF EXISTS "${table}_write_record" ON "${table}";`,
    )
    .join("\n");
}

/**
 * Desired-state DDL wired into `renderDerivedDdl()` for `db:check`.
 * Drizzle schema owns `WriteReceipt` and `WriteReceiptEntry` tables/indexes;
 * this emits the trigger function and every table trigger.
 */
export function writeRecorderDesiredDdl(): string {
  return [writeRecorderFunctionDdl(), writeRecorderTriggersDdl()].join("\n\n");
}

/**
 * Hot-table groupings used to split trigger installation across small,
 * bounded-lock migrations. `db-migrate.ts` takes `SHARE ROW EXCLUSIVE` on every
 * table named in a migration upfront, so isolating hot write tables into small
 * batches keeps each deploy transaction's lock footprint minimal.
 */
const HOT_MONEY_TABLES = new Set([
  "Decision",
  "Expense",
  "ExpenseAttribution",
  "FinancialAccount",
  "FinancialTransaction",
  "FinancialTransactionAllocation",
  "LedgerSourceClaim",
  "LedgerTransfer",
  "Purchase",
  "PurchasePaymentEvidence",
]);

const HOT_CATALOG_TABLES = new Set([
  "Entity",
  "EntityAttachment",
  "EntityExternalId",
  "EntityLink",
  "InventoryEntry",
  "Price",
  "Product",
  "ProductUnitMapping",
  "Vendor",
  "VendorAccount",
]);

const HOT_INGEST_AND_SHIPMENT_TABLES = new Set([
  "Email",
  "NeedsYouQuestion",
  "OrderMail",
  "OrderMailAttachment",
  "OrderMailEvent",
  "PhotoGroupProposal",
  "PhotoInventoryEvidence",
  "PhotoRunImage",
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
]);

export type WriteRecorderTriggerBatch = {
  readonly slug: string;
  readonly description: string;
  readonly tables: readonly RecordedWriteTable[];
  readonly sql: string;
};

/** Partition all triggers into 5 ordered migration batches by write temperature. */
export function writeRecorderTriggerBatches(): readonly WriteRecorderTriggerBatch[] {
  const all = allTriggeredWriteTables();
  const coldA: RecordedWriteTable[] = [];
  const coldB: RecordedWriteTable[] = [];
  const ingestAndShipment: RecordedWriteTable[] = [];
  const catalogCore: RecordedWriteTable[] = [];
  const moneyCore: RecordedWriteTable[] = [];

  for (const entry of all) {
    if (HOT_MONEY_TABLES.has(entry.table)) {
      moneyCore.push(entry);
    } else if (HOT_CATALOG_TABLES.has(entry.table)) {
      catalogCore.push(entry);
    } else if (HOT_INGEST_AND_SHIPMENT_TABLES.has(entry.table)) {
      ingestAndShipment.push(entry);
    } else if (entry.table.localeCompare("M") < 0) {
      coldA.push(entry);
    } else {
      coldB.push(entry);
    }
  }

  return [
    {
      slug: "write_recorder_triggers_cold_a",
      description: "Low-traffic domain tables (A-L)",
      tables: coldA,
      sql: coldA.map(writeRecorderTriggerDdl).join("\n"),
    },
    {
      slug: "write_recorder_triggers_cold_b",
      description: "Low-traffic domain tables (M-Z)",
      tables: coldB,
      sql: coldB.map(writeRecorderTriggerDdl).join("\n"),
    },
    {
      slug: "write_recorder_triggers_ingest_shipping",
      description: "Ingest, photo-import, run, and shipping tables",
      tables: ingestAndShipment,
      sql: ingestAndShipment.map(writeRecorderTriggerDdl).join("\n"),
    },
    {
      slug: "write_recorder_triggers_catalog_core",
      description: "Hot catalog and entity core tables",
      tables: catalogCore,
      sql: catalogCore.map(writeRecorderTriggerDdl).join("\n"),
    },
    {
      slug: "write_recorder_triggers_money_core",
      description: "Hot money, ledger, and decision core tables",
      tables: moneyCore,
      sql: moneyCore.map(writeRecorderTriggerDdl).join("\n"),
    },
  ];
}
