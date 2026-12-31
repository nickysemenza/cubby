CREATE TABLE "WriteReceipt" (
	"id" uuid PRIMARY KEY,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"sealedAt" timestamp,
	"undoneAt" timestamp,
	"parentReceiptId" uuid,
	"section" text,
	"entityKind" text,
	"survivorId" uuid,
	"donorIds" jsonb,
	"referenceDigest" jsonb,
	"actorKind" text,
	"actorId" text
);
--> statement-breakpoint
CREATE TABLE "WriteReceiptEntry" (
	"receiptId" uuid,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "WriteReceiptEntry_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"tableName" text NOT NULL,
	"pk" jsonb NOT NULL,
	"op" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	CONSTRAINT "WriteReceiptEntry_pkey" PRIMARY KEY("receiptId","seq"),
	CONSTRAINT "WriteReceiptEntry_op_check" CHECK ("op" IN ('INSERT', 'UPDATE', 'DELETE'))
);
--> statement-breakpoint
CREATE INDEX "WriteReceipt_survivor_idx" ON "WriteReceipt" ("entityKind","survivorId","createdAt" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "WriteReceipt_live_idx" ON "WriteReceipt" ("createdAt") WHERE "undoneAt" IS NULL AND "sealedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "WriteReceiptEntry_row_idx" ON "WriteReceiptEntry" ("tableName","pk","receiptId");--> statement-breakpoint
ALTER TABLE "WriteReceiptEntry" ADD CONSTRAINT "WriteReceiptEntry_receiptId_WriteReceipt_id_fkey" FOREIGN KEY ("receiptId") REFERENCES "WriteReceipt"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION cubby_write_record() RETURNS trigger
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
END $$;
