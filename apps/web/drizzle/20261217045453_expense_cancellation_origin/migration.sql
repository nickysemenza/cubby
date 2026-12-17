LOCK TABLE "Purchase", "Expense" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
ALTER TABLE "Expense" ADD COLUMN "offsetsExpenseId" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "Expense_offsetsExpenseId_key" ON "Expense" ("offsetsExpenseId") WHERE "deletedAt" IS NULL AND "offsetsExpenseId" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "Expense_offsetsExpenseId_idx" ON "Expense" ("offsetsExpenseId");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_offsetsExpenseId_Expense_id_fk" FOREIGN KEY ("offsetsExpenseId") REFERENCES "Expense"("id");--> statement-breakpoint
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_offset_original_check" CHECK ("offsetsExpenseId" IS NULL OR ("offsetsExpenseId" <> "id" AND "purchaseId" IS NOT NULL AND "economicRole" = 'vendor'));--> statement-breakpoint
-- The old writer supplied only a display label. Require a recorded cancellation
-- and a unique inverse for every live line in the purchase before linking any.
WITH matches AS (
  SELECT r.id AS reversal, o.id AS original, p.id AS purchase,
    count(*) OVER (PARTITION BY r.id) AS originals,
    count(*) OVER (PARTITION BY o.id) AS reversals
  FROM "Purchase" p
  JOIN "Expense" r ON r."purchaseId" = p.id
  JOIN "Expense" o ON o."purchaseId" = p.id AND o.id <> r.id
  WHERE p."lifecycleDisposition" = 'cancelled' AND p."statedTotalMinor" = 0
    AND p."deletedAt" IS NULL AND r."deletedAt" IS NULL AND o."deletedAt" IS NULL
    AND r.name = o.name || ' — cancelled'
    AND r."economicRole" = 'vendor' AND o."economicRole" = 'vendor'
    AND NOT r.future AND NOT o.future AND r."lineKind" = o."lineKind"
    AND r."bookingTransactionCode" IS NULL AND o."bookingTransactionCode" IS NULL
    AND r."costMinor" = -o."costMinor"
    AND r."productId" IS NOT DISTINCT FROM o."productId"
    AND r."productQuantity" IS NOT DISTINCT FROM -o."productQuantity"
), proven AS (
  SELECT m.* FROM matches m
  WHERE NOT EXISTS (
    SELECT FROM "Expense" e
    WHERE e."purchaseId" = m.purchase AND e."deletedAt" IS NULL
      AND (SELECT count(*) FROM matches x WHERE x.originals = 1 AND x.reversals = 1
        AND e.id IN (x.original, x.reversal)) <> 1
  )
)
UPDATE "Expense" e SET "offsetsExpenseId" = proven.original
FROM proven WHERE e.id = proven.reversal;
