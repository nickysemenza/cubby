CREATE INDEX IF NOT EXISTS "Decision_reimport_purchase_obs_idx" ON "Decision" (("value" ->> 'observationId')) WHERE "channel" = 'assignment' AND "field" = 'reimport-purchase' AND "kind" = 'set';

-- Upgrade stored Email QualitySnapshot rows from rulesVersion 3 to 4 so
-- Email quality scores stay assessed immediately after the #3206 rule fix
-- (email_relevance_undecided passes when linked/completedImport or classified,
-- and stays not_applicable only for history-held Emails).
UPDATE "QualitySnapshot" q
SET
	"rulesVersion" = 4,
	"checks" = jsonb_set(
		q."checks",
		'{email_relevance_undecided}',
		to_jsonb(
			CASE
				WHEN e."deletedAt" IS NULL
					AND e."status" IN ('pending', 'unsettled', 'completed')
					AND e."classification" IS NOT DISTINCT FROM 'uncertain'
					AND e."classificationReason" IS NOT DISTINCT FROM 'Awaiting mailbox history classification'
					AND NOT EXISTS (
						SELECT 1 FROM "AppSettings" s
						WHERE s."id" = '00000000-0000-4000-8000-000000000078'
							AND s."metadata"->>'historyEnabledAt' IS NOT NULL
					)
				THEN 'not_applicable'
				WHEN q."checks"->>'email_relevance_undecided' = 'not_applicable'
					OR (e."classification" IS NOT NULL AND e."classification" <> 'uncertain')
				THEN 'pass'
				ELSE 'gap'
			END
		)
	),
	"computedAt" = now()
FROM "Email" e
WHERE q."kind" = 'email'
	AND q."rulesVersion" = 3
	AND e."id" = q."entityId";
