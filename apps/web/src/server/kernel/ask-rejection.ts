/**
 * A provider's rejection of an Ask's own content (ADR 0029 section 8): the
 * same input meets it again, so a non-hosted Ask that spent its attempts on
 * one is settled, not Stuck. Read from the stored raw error (`rawError`).
 */
import { askState } from "@cubby/schemas/kernel/machinery";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

/**
 * Rejections of the request's own content (malformed, too large, an
 * unsupported or unreadable attachment such as a password-protected PDF).
 */
export const REJECTED_CONTENT = new Set([400, 413, 415, 422]);

const storedCauses = z.object({
  causes: z.array(
    z.object({
      name: z.string().optional(),
      status: z.number().optional(),
      message: z.string().optional(),
    }),
  ),
});

/** The provider's message when a stored raw error rejected the request's content. */
export const storedContentRejection = (raw: string | null): string | null => {
  if (!raw) return null;
  try {
    const parsed = storedCauses.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return (
      parsed.data.causes.find(
        (cause) =>
          cause.name === "ProviderRejectedError" &&
          cause.status !== undefined &&
          REJECTED_CONTENT.has(cause.status),
      )?.message ?? null
    );
  } catch {
    // SILENT: an unparseable stored error is no proven rejection.
    return null;
  }
};

const contentRejectionPath = `$.causes[*] ? (@.name == "ProviderRejectedError" && (${[
  ...REJECTED_CONTENT,
]
  .map((status) => `@.status == ${status}`)
  .join(" || ")}))`;

/** SQL true when an `"Ask"` row settled on a content rejection. */
export const askRejectedSql = (a: SQL): SQL => sql`(NOT ${a}.hosted
  AND ${a}.state = ${askState.enum.queued} AND ${a}."cancelledAt" IS NULL
  AND ${a}.attempts >= ${a}."maxAttempts"
  AND CASE WHEN pg_input_is_valid(${a}."lastError", ${"jsonb"})
    THEN jsonb_path_exists(${a}."lastError"::jsonb, ${contentRejectionPath}::jsonpath)
    ELSE false END)`;

/** SQL true when an `"Ask"` row counts toward Stuck: unknown, or out of attempts and not settled. */
export const askStuckSql = (a: SQL): SQL => sql`(${a}."cancelledAt" IS NULL
  AND (${a}.state = ${askState.enum.unknown}
    OR (${a}.state = ${askState.enum.queued} AND ${a}.attempts >= ${a}."maxAttempts"
      AND NOT ${askRejectedSql(a)})))`;
