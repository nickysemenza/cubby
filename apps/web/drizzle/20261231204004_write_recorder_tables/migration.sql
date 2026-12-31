CREATE TABLE "WriteReceipt" (
	"id" uuid PRIMARY KEY,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "WriteReceipt_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"recorderVersion" integer DEFAULT 1 NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	"sealedAt" timestamp,
	"undoneAt" timestamp,
	"parentReceiptId" uuid,
	"section" text,
	"entityKind" text,
	"survivorId" uuid,
	"donorIds" jsonb,
	"entryCount" integer,
	"referenceDigest" jsonb,
	"sealedDecisions" jsonb,
	"undoDecisionLinks" jsonb,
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
	"beforeJsonNulls" text[],
	"afterJsonNulls" text[],
	CONSTRAINT "WriteReceiptEntry_pkey" PRIMARY KEY("receiptId","seq"),
	CONSTRAINT "WriteReceiptEntry_op_check" CHECK ("op" IN ('INSERT', 'UPDATE', 'DELETE'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "WriteReceipt_seq_unique" ON "WriteReceipt" ("seq");--> statement-breakpoint
CREATE INDEX "WriteReceipt_survivor_idx" ON "WriteReceipt" ("entityKind","survivorId","seq" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "WriteReceipt_live_idx" ON "WriteReceipt" ("seq") WHERE "undoneAt" IS NULL AND "sealedAt" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "WriteReceiptEntry_row_idx" ON "WriteReceiptEntry" ("tableName",md5("pk"::text),"receiptId");--> statement-breakpoint
ALTER TABLE "WriteReceiptEntry" ADD CONSTRAINT "WriteReceiptEntry_receiptId_WriteReceipt_id_fkey" FOREIGN KEY ("receiptId") REFERENCES "WriteReceipt"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION cubby_write_record() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  receipt_id text := current_setting('cubby.write_receipt', true);
  pk_cols text[] := TG_ARGV[0]::text[];
  json_cols text[] := TG_ARGV[1]::text[];
  before_row jsonb;
  after_row jsonb;
  before_diff jsonb;
  after_diff jsonb;
  before_jnulls text[] := '{}'::text[];
  after_jnulls text[] := '{}'::text[];
  old_pk jsonb;
  new_pk jsonb;
  col text;
  is_json_null boolean;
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
    IF cardinality(json_cols) > 0 THEN
      FOREACH col IN ARRAY json_cols LOOP
        IF jsonb_typeof(after_row -> col) = 'null' THEN
          EXECUTE format('SELECT ($1).%I IS NOT NULL', col) USING NEW INTO is_json_null;
          IF is_json_null THEN after_jnulls := array_append(after_jnulls, col); END IF;
        END IF;
      END LOOP;
    END IF;
    INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after", "beforeJsonNulls", "afterJsonNulls")
    VALUES (receipt_id::uuid, TG_TABLE_NAME, new_pk, 'INSERT', NULL, after_row, NULL, nullif(after_jnulls, '{}'::text[]));
  ELSIF TG_OP = 'DELETE' THEN
    before_row := to_jsonb(OLD);
    old_pk := '{}'::jsonb;
    FOREACH col IN ARRAY pk_cols LOOP
      old_pk := old_pk || jsonb_build_object(col, before_row -> col);
    END LOOP;
    IF cardinality(json_cols) > 0 THEN
      FOREACH col IN ARRAY json_cols LOOP
        IF jsonb_typeof(before_row -> col) = 'null' THEN
          EXECUTE format('SELECT ($1).%I IS NOT NULL', col) USING OLD INTO is_json_null;
          IF is_json_null THEN before_jnulls := array_append(before_jnulls, col); END IF;
        END IF;
      END LOOP;
    END IF;
    INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after", "beforeJsonNulls", "afterJsonNulls")
    VALUES (receipt_id::uuid, TG_TABLE_NAME, old_pk, 'DELETE', before_row, NULL, nullif(before_jnulls, '{}'::text[]), NULL);
  ELSE
    IF OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
    before_row := to_jsonb(OLD);
    after_row := to_jsonb(NEW);
    old_pk := '{}'::jsonb;
    new_pk := '{}'::jsonb;
    FOREACH col IN ARRAY pk_cols LOOP
      old_pk := old_pk || jsonb_build_object(col, before_row -> col);
      new_pk := new_pk || jsonb_build_object(col, after_row -> col);
    END LOOP;
    IF cardinality(json_cols) > 0 THEN
      FOREACH col IN ARRAY json_cols LOOP
        IF jsonb_typeof(before_row -> col) = 'null' THEN
          EXECUTE format('SELECT ($1).%I IS NOT NULL', col) USING OLD INTO is_json_null;
          IF is_json_null THEN before_jnulls := array_append(before_jnulls, col); END IF;
        END IF;
        IF jsonb_typeof(after_row -> col) = 'null' THEN
          EXECUTE format('SELECT ($1).%I IS NOT NULL', col) USING NEW INTO is_json_null;
          IF is_json_null THEN after_jnulls := array_append(after_jnulls, col); END IF;
        END IF;
      END LOOP;
    END IF;
    IF old_pk IS DISTINCT FROM new_pk THEN
      INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after", "beforeJsonNulls", "afterJsonNulls")
      VALUES
        (receipt_id::uuid, TG_TABLE_NAME, old_pk, 'DELETE', before_row, NULL, nullif(before_jnulls, '{}'::text[]), NULL),
        (receipt_id::uuid, TG_TABLE_NAME, new_pk, 'INSERT', NULL, after_row, NULL, nullif(after_jnulls, '{}'::text[]));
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
      WHERE (before_row -> k) IS DISTINCT FROM (after_row -> k)
         OR (k = ANY(before_jnulls)) IS DISTINCT FROM (k = ANY(after_jnulls));
      IF before_diff = '{}'::jsonb THEN RETURN NULL; END IF;
      before_jnulls := ARRAY(SELECT c FROM unnest(before_jnulls) AS c WHERE before_diff ? c);
      after_jnulls := ARRAY(SELECT c FROM unnest(after_jnulls) AS c WHERE after_diff ? c);
      INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", "pk", "op", "before", "after", "beforeJsonNulls", "afterJsonNulls")
      VALUES (receipt_id::uuid, TG_TABLE_NAME, new_pk, 'UPDATE', before_diff, after_diff, nullif(before_jnulls, '{}'::text[]), nullif(after_jnulls, '{}'::text[]));
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION cubby_write_receipt_collapse(p_receipt_id uuid, p_table text)
RETURNS TABLE (
  pk jsonb,
  first_seq bigint,
  last_seq bigint,
  first_op text,
  last_op text,
  net_op text,
  first_before jsonb,
  before_jnulls text[],
  last_after jsonb,
  after_jnulls text[],
  changed_cols text[]
) LANGUAGE sql STABLE AS $$
  WITH raw AS (
    SELECT seq, e.pk, e.op, e.before, e.after, e."beforeJsonNulls", e."afterJsonNulls"
    FROM "WriteReceiptEntry" e
    WHERE e."receiptId" = p_receipt_id AND e."tableName" = p_table
  ),
  bounds AS (
    SELECT r.pk, min(r.seq) AS first_seq, max(r.seq) AS last_seq,
      (array_agg(r.op ORDER BY r.seq ASC))[1] AS first_op,
      (array_agg(r.op ORDER BY r.seq DESC))[1] AS last_op
    FROM raw r GROUP BY r.pk
  ),
  fb AS (
    SELECT sub.pk, jsonb_object_agg(sub.k, sub.v) AS first_before,
      coalesce(array_agg(sub.k) FILTER (WHERE sub.is_jnull), '{}'::text[]) AS before_jnulls
    FROM (
      SELECT DISTINCT ON (r.pk, kv.k) r.pk, kv.k, kv.v,
        (r."beforeJsonNulls" IS NOT NULL AND kv.k = ANY(r."beforeJsonNulls")) AS is_jnull
      FROM raw r CROSS JOIN LATERAL jsonb_each(r.before) AS kv(k, v)
      WHERE r.before IS NOT NULL ORDER BY r.pk, kv.k, r.seq ASC
    ) sub GROUP BY sub.pk
  ),
  la AS (
    SELECT sub.pk, jsonb_object_agg(sub.k, sub.v) AS last_after,
      coalesce(array_agg(sub.k) FILTER (WHERE sub.is_jnull), '{}'::text[]) AS after_jnulls
    FROM (
      SELECT DISTINCT ON (r.pk, kv.k) r.pk, kv.k, kv.v,
        (r."afterJsonNulls" IS NOT NULL AND kv.k = ANY(r."afterJsonNulls")) AS is_jnull
      FROM raw r CROSS JOIN LATERAL jsonb_each(r.after) AS kv(k, v)
      WHERE r.after IS NOT NULL ORDER BY r.pk, kv.k, r.seq DESC
    ) sub GROUP BY sub.pk
  ),
  net AS (
    SELECT b.pk, b.first_seq, b.last_seq, b.first_op, b.last_op,
      CASE
        WHEN b.first_op = 'INSERT' AND b.last_op = 'DELETE' THEN 'noop'
        WHEN b.first_op = 'INSERT' THEN 'insert'
        WHEN b.last_op = 'DELETE' THEN 'delete'
        ELSE 'update'
      END AS base_op,
      CASE WHEN b.first_op = 'INSERT' THEN NULL ELSE fb.first_before END AS first_before,
      CASE WHEN b.first_op = 'INSERT' THEN '{}'::text[] ELSE coalesce(fb.before_jnulls, '{}'::text[]) END AS before_jnulls,
      CASE WHEN b.last_op = 'DELETE' THEN NULL ELSE la.last_after END AS last_after,
      CASE WHEN b.last_op = 'DELETE' THEN '{}'::text[] ELSE coalesce(la.after_jnulls, '{}'::text[]) END AS after_jnulls
    FROM bounds b LEFT JOIN fb ON fb.pk = b.pk LEFT JOIN la ON la.pk = b.pk
  ),
  diffed AS (
    SELECT n.*,
      CASE WHEN n.base_op = 'update' THEN (
        SELECT coalesce(array_agg(k ORDER BY k), '{}'::text[])
        FROM jsonb_object_keys(coalesce(n.last_after, '{}'::jsonb)) AS k
        WHERE (n.first_before -> k) IS DISTINCT FROM (n.last_after -> k)
           OR (k = ANY(n.before_jnulls)) IS DISTINCT FROM (k = ANY(n.after_jnulls))
      ) ELSE '{}'::text[] END AS changed_cols
    FROM net n
  )
  SELECT d.pk, d.first_seq, d.last_seq, d.first_op, d.last_op,
    CASE WHEN d.base_op = 'update' AND cardinality(d.changed_cols) = 0 THEN 'noop' ELSE d.base_op END AS net_op,
    d.first_before, d.before_jnulls, d.last_after, d.after_jnulls, d.changed_cols
  FROM diffed d;
$$;
