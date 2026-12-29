ALTER TABLE "SourceTransactionRecord"
  DROP CONSTRAINT "SourceTransactionRecord_identity_check",
  ADD CONSTRAINT "SourceTransactionRecord_identity_check" CHECK (
    (("id" = "eventId" OR "retiredAt" IS NOT NULL)
      AND "identityScope" IS NOT NULL
      AND "identityKind" IS NOT NULL
      AND (
        ("identityKind" = 'provider' AND "providerIdentity" IS NOT NULL
          AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL)
        OR ("identityKind" = 'positioned' AND "providerIdentity" IS NULL
          AND "physicalImportId" IS NOT NULL AND "physicalPosition" IS NOT NULL AND "physicalPosition" > 0)
        OR ("identityKind" IN ('reviewed', 'legacy') AND "providerIdentity" IS NULL
          AND "physicalImportId" IS NULL AND "physicalPosition" IS NULL)
      ))
    OR ("id" <> "eventId" AND "retiredAt" IS NULL AND "identityKind" IS NULL
      AND "identityScope" IS NULL AND "providerIdentity" IS NULL AND "physicalImportId" IS NULL
      AND "physicalPosition" IS NULL AND "currentObservationId" IS NULL AND "accountId" IS NULL
      AND "acceptedTransactionId" IS NULL AND "supersededByEventId" IS NULL
      AND "replacementObservationId" IS NULL AND "withdrawnAt" IS NULL AND "withdrawalImportId" IS NULL)
  ),
  ADD CONSTRAINT "SourceTransactionRecord_replacement_event_check" CHECK (
    "replacementObservationId" IS NULL OR "supersededByEventId" IS NOT NULL
  );
--> statement-breakpoint
ALTER TABLE "LedgerSourceClaim"
  DROP CONSTRAINT "LedgerSourceClaim_reconciliation_check",
  ADD CONSTRAINT "LedgerSourceClaim_reconciliation_check" CHECK (
    abs("targetAmountMinor") <= 100000000000000
    AND coalesce(jsonb_typeof("normalizedEvidence"->'amount') = 'number', false)
    AND ("normalizedEvidence"->>'amount')::numeric * 100 = trunc(("normalizedEvidence"->>'amount')::numeric * 100)
    AND abs(("normalizedEvidence"->>'amount')::numeric * 100) <= 100000000000000
    AND (
      ("reconciliationDecision" = 'amounts_match' AND "reconciliationNote" IS NULL
        AND ("normalizedEvidence"->>'amount')::numeric * 100 = "targetAmountMinor")
      OR ("reconciliationDecision" = 'accept_target_amount' AND "reconciliationNote" IS NOT NULL
        AND length(trim("reconciliationNote")) > 0
        AND ("normalizedEvidence"->>'amount')::numeric * 100 <> "targetAmountMinor")
    )
  );
--> statement-breakpoint
ALTER TABLE "Ingredient"
  DROP CONSTRAINT "Ingredient_derived_transform_check",
  ADD CONSTRAINT "Ingredient_derived_transform_check" CHECK (
    ("derivedFromIngredientId" IS NULL AND "yieldFactor" IS NULL AND "nutritionMode" IS NULL AND "derivedPart" IS NULL)
    OR ("derivedFromIngredientId" IS NOT NULL AND "derivedFromIngredientId" <> "id"
      AND "yieldFactor" IS NOT NULL AND "yieldFactor" > 0 AND "yieldFactor" < 'Infinity'::double precision
      AND "nutritionMode" IS NOT NULL AND "nutritionMode" IN ('conserved', 'override')
      AND ("derivedPart" IS NULL OR "derivedPart" IN ('whole', 'zest', 'juice', 'flesh', 'peel', 'yolk', 'white', 'seed', 'leaf', 'stem', 'skin', 'bone')))
  );
