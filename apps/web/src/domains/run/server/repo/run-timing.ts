/**
 * Run admission and timing vocabulary shared by Run writers and readers
 * (ADR 0036): the member-promotion progress key, a member Run's admission
 * class, retry backoff, and ISO text for raw timestamp reads.
 */
import { runCause, runTrigger } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import { sqlEnumConstant } from "~/server/db/sql-enum";

/** Progress key marking a member-promoted Run. */
export const PASS_MEMBER_KEY = "memberRequestedAt";

const memberCause = sqlEnumConstant(runCause, "member_request");
const foregroundTrigger = sqlEnumConstant(runTrigger, "foreground");
const manualTrigger = sqlEnumConstant(runTrigger, "manual");

/** includes-deleted: the origin keeps its admission class after deletion or retirement. */
export const memberRunIdSql = (id: SQL): SQL => sql`EXISTS (
  SELECT 1 FROM "Run" r WHERE r.id = ${id}
    AND (r.cause = ${memberCause} OR r.trigger IN (${manualTrigger}, ${foregroundTrigger}))
)`;

/** Attempt `n`'s backoff: 30 s doubling to an hour. */
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
export const backoffMs = (attempts: number): number =>
  Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));

/**
 * A `timestamp` (UTC wall time) as ISO text with `Z`. Raw statements return
 * driver strings without a zone, which `new Date` would read as local time.
 */
export const isoText = (expression: SQL): SQL =>
  sql`to_char(${expression}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
