import {
  recordedWriteTables,
  type RecordedWriteTable,
} from "../../src/server/db/write-recorder-tables";

const textArray = (values: readonly string[]) =>
  `{${values.map((value) => `"${value}"`).join(",")}}`;

export const writeRecorderTablesDdl =
  () => `CREATE TABLE IF NOT EXISTS "WriteReceipt" (
  "id" uuid PRIMARY KEY,
  "createdAt" timestamp NOT NULL DEFAULT now(),
  "undoneAt" timestamp
);

CREATE TABLE IF NOT EXISTS "WriteReceiptEntry" (
  "receiptId" uuid NOT NULL REFERENCES "WriteReceipt"("id") ON DELETE CASCADE,
  "seq" bigint GENERATED ALWAYS AS IDENTITY,
  "tableName" text NOT NULL,
  "pk" jsonb NOT NULL,
  "op" text NOT NULL CHECK ("op" IN ('INSERT', 'UPDATE', 'DELETE')),
  "before" jsonb,
  "after" jsonb,
  PRIMARY KEY ("receiptId", "seq")
);`;

/**
 * Row-level AFTER INSERT/UPDATE/DELETE recorder invoked only when a transaction
 * sets `cubby.write_receipt` to a non-empty receipt UUID. Captures table name,
 * primary key JSONB, op, full before/after row images, and monotonic sequence.
 * No-op UPDATEs (identical JSONB images) are skipped. Primary-key updates are
 * split into DELETE(old_pk) + INSERT(new_pk) so row collapse stays sound.
 */
export const writeRecorderFunctionDdl =
  () => `CREATE OR REPLACE FUNCTION cubby_write_record() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  receipt_id text := current_setting('cubby.write_receipt', true);
  pk_cols text[] := TG_ARGV[0]::text[];
  before_row jsonb;
  after_row jsonb;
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
      INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after")
      VALUES (receipt_id::uuid, TG_TABLE_NAME, new_pk, 'UPDATE', before_row, after_row);
    END IF;
  END IF;
  RETURN NULL;
END $$;`;

export const writeRecorderTriggerDdl = ({
  table,
  pkColumns,
}: RecordedWriteTable): string =>
  `CREATE OR REPLACE TRIGGER "${table}_write_record" AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH ROW WHEN (current_setting('cubby.write_receipt', true) <> '') EXECUTE FUNCTION cubby_write_record('${textArray(pkColumns)}');`;

/** All write-recorder triggers across every `recorded` table. */
export function writeRecorderTriggersDdl(): string {
  return recordedWriteTables().map(writeRecorderTriggerDdl).join("\n");
}

/** Drops every write-recorder trigger (used by interleaved overhead benchmarks). */
export function dropWriteRecorderTriggersDdl(): string {
  return recordedWriteTables()
    .map(
      ({ table }) =>
        `DROP TRIGGER IF EXISTS "${table}_write_record" ON "${table}";`,
    )
    .join("\n");
}

/** Full DDL: receipt tables, trigger function, and one trigger per recorded table. */
export function writeRecorderDdl(): string {
  return [
    writeRecorderTablesDdl(),
    writeRecorderFunctionDdl(),
    writeRecorderTriggersDdl(),
  ].join("\n\n");
}
