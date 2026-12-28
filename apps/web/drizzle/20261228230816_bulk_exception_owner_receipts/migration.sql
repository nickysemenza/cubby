CREATE TABLE "DerivedWriteReceipt" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "DerivedWriteReceipt_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"table" text NOT NULL,
	"columns" text[] NOT NULL,
	"xid" xid8 NOT NULL,
	"rows" integer NOT NULL,
	"owners" jsonb NOT NULL,
	"affected" integer NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "DerivedWriteReceiptSettlement" (
	"receiptId" bigint,
	"id" bigint GENERATED ALWAYS AS IDENTITY (sequence name "DerivedWriteReceiptSettlement_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"changed" integer NOT NULL,
	"unchanged" integer NOT NULL,
	"removed" integer NOT NULL,
	"superseded" integer NOT NULL,
	"shared" integer NOT NULL,
	CONSTRAINT "DerivedWriteReceiptSettlement_pkey" PRIMARY KEY("receiptId","id")
);
--> statement-breakpoint
CREATE TABLE "DerivedWriteReceiptTarget" (
	"entityId" uuid,
	"receiptId" bigint,
	"kind" text NOT NULL,
	CONSTRAINT "DerivedWriteReceiptTarget_pkey" PRIMARY KEY("entityId","receiptId")
);
--> statement-breakpoint
CREATE INDEX "DerivedWriteReceiptTarget_kind_idx" ON "DerivedWriteReceiptTarget" ("kind");
--> statement-breakpoint
CREATE OR REPLACE VIEW "DerivedWriteReceiptStatus" AS
SELECT r.id, r."table", r.columns, r.rows, r.owners, r.affected,
  s.changed + s.unchanged + s.removed AS checked,
  s.changed, s.unchanged, s.removed, s.superseded, s.shared,
  r.affected - s.changed - s.unchanged - s.removed - s.superseded AS pending,
  r."createdAt"
FROM "DerivedWriteReceipt" r CROSS JOIN LATERAL (
  SELECT coalesce(sum(changed), 0) AS changed, coalesce(sum(unchanged), 0) AS unchanged,
    coalesce(sum(removed), 0) AS removed, coalesce(sum(superseded), 0) AS superseded,
    coalesce(sum(shared), 0) AS shared
  FROM "DerivedWriteReceiptSettlement" WHERE "receiptId" = r.id
) s;
