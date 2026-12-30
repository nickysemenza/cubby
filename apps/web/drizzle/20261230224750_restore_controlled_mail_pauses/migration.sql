-- Controlled imports no longer pause a mailbox. Give each paused mailbox back
-- the automatic-import switch its pause turned off. A Worker from before this
-- release may write the key again; reading the settings restores it the same way.
UPDATE "AppSettings"
SET "metadata" = ("metadata" - 'controlledPauses') || jsonb_build_object(
	'enabledMailboxes',
	(
		SELECT coalesce(jsonb_agg(mailbox.id ORDER BY mailbox.id COLLATE "C"), '[]'::jsonb)
		FROM (
			SELECT jsonb_array_elements_text(coalesce("metadata"->'enabledMailboxes', '[]'::jsonb)) AS id
			UNION
			SELECT pause->>'mailboxId'
			FROM jsonb_array_elements(coalesce(nullif("metadata"->'controlledPauses', 'null'::jsonb), '[]'::jsonb)) AS pause
			WHERE pause->'enabledBefore' = 'true'::jsonb
		) AS mailbox
	)
), "updatedAt" = now()
WHERE "id" = '00000000-0000-4000-8000-000000000078'
	AND "metadata" ? 'controlledPauses';
