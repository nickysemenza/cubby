LOCK TABLE "StandingRule" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
	row_count bigint;
BEGIN
	SELECT count(*) INTO row_count FROM "StandingRule";
	IF row_count > 0 THEN
		RAISE EXCEPTION 'Refusing to drop StandingRule: % row(s) still present', row_count;
	END IF;
END $$;--> statement-breakpoint
-- cubby:contract deploy the preceding standing-rules removal commit first so both Workers stop querying StandingRule before this drop migration runs; refuses if any row exists
DROP TABLE "StandingRule";