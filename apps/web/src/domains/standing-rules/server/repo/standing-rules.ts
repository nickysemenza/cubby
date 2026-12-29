import type { ActorContext } from "@cubby/schemas/context";
import { financialAccountShortcode } from "@cubby/schemas/identifiers";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import {
  financeRuleDirectionSchema,
  standingRuleCreateInputSchema,
  standingRuleMatchSchema,
  standingRuleOutcomeSchema,
  standingRulePreviewClustersInputSchema,
  type StandingRuleApproveInput,
  type StandingRuleCluster,
  type StandingRuleCreateInput,
  type StandingRuleDeleteInput,
  type StandingRuleDeleteOutput,
  type StandingRuleDomain,
  type StandingRuleDraft,
  type StandingRuleListInput,
  type StandingRulePreviewClustersInput,
  type StandingRuleRecord,
  type StandingRuleSource,
  type StandingRuleStatus,
  type StandingRuleUpdateInput,
} from "@cubby/schemas/standing-rule";
import {
  SHORTCODE_BODY_LENGTH,
  SHORTCODE_CHARS,
} from "@cubby/schemas/values/shortcode";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

import { assertAssignableSpendingCategoryShortcode } from "~/domains/spending-category/server/repo/assignable";
import {
  financeClusterKey,
  matchFinanceStandingRule,
} from "~/domains/standing-rules/server/policy/match-standing-rule";
import { resolveRawDescription } from "~/domains/transaction-import/server/policy/source-intake-plan";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { financialAccount } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import {
  standingRule,
  type StandingRuleRow,
} from "~/server/db/tables/standing-rules";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const SHORTCODE_ATTEMPTS = 6;

/** `RUL-` plus a body from the shared OCR-safe shortcode alphabet. */
function generateStandingRuleShortcode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SHORTCODE_BODY_LENGTH));
  let body = "";
  for (const byte of bytes)
    body += SHORTCODE_CHARS[byte % SHORTCODE_CHARS.length];
  return `RUL-${body}`;
}

/** Row to wire record; null when stored JSON no longer parses. */
function toStandingRuleRecord(row: StandingRuleRow): StandingRuleRecord | null {
  const match = standingRuleMatchSchema.safeParse(row.match);
  const outcome = standingRuleOutcomeSchema.safeParse(row.outcome);
  if (!match.success || !outcome.success) return null;
  return {
    id: row.shortcode,
    shortcode: row.shortcode,
    domain: row.domain,
    status: row.status,
    source: row.source,
    priority: row.priority,
    label: row.label,
    match: match.data,
    outcome: outcome.data,
    confidence: row.confidence,
    hitCount: row.hitCount,
    lastMatchedAt: row.lastMatchedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRecordOrThrow(row: StandingRuleRow): StandingRuleRecord {
  const record = toStandingRuleRecord(row);
  if (!record)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Standing rule ${row.shortcode} has an unreadable match or outcome.`,
    );
  return record;
}

function liveRecords(rows: readonly StandingRuleRow[]): StandingRuleRecord[] {
  return rows.flatMap((row) => {
    const record = toStandingRuleRecord(row);
    return record ? [record] : [];
  });
}

function assertDomainsAgree(draft: {
  match: StandingRuleDraft["match"];
  outcome: StandingRuleDraft["outcome"];
}): StandingRuleDomain {
  if (draft.match.domain !== draft.outcome.domain)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A standing rule's match and outcome must name the same domain.",
    );
  return draft.match.domain;
}

function actorDecisionColumns(actor: ActorContext) {
  return actor.channel === "system"
    ? { actorKind: "system" as const, actorId: actor.userId }
    : actor.agentId
      ? { actorKind: "agent" as const, actorId: actor.agentId }
      : { actorKind: "member" as const, actorId: actor.userId };
}

/** Provenance for every rule lifecycle change: who set which status, when. */
async function recordRuleDecision(
  db: Database,
  actor: ActorContext,
  row: Pick<StandingRuleRow, "id" | "shortcode" | "label">,
  status: StandingRuleStatus | "deleted",
): Promise<void> {
  await repositoryQueries(db)
    .insert(decision)
    .values({
      channel: "assignment",
      subject: `standingRule:${row.id}`,
      slot: "status",
      field: "status",
      kind: "set",
      value: { status, shortcode: row.shortcode, label: row.label },
      ...actorDecisionColumns(actor),
    });
}

async function findLiveRuleByShortcode(
  db: Database,
  shortcode: string,
): Promise<StandingRuleRow> {
  const [row] = await repositoryQueries(db)
    .select()
    .from(standingRule)
    .where(
      and(
        eq(standingRule.shortcode, shortcode.trim().toUpperCase()),
        isNull(standingRule.deletedAt),
      ),
    )
    .limit(1)
    .for("update");
  if (!row)
    throw createAppError(
      "REFERENCED_RECORD_MISSING",
      `Standing rule ${shortcode} was not found.`,
    );
  return row;
}

/** Live rules, ordered by domain, priority, then creation. */
export async function listStandingRules(
  db: Database,
  input: StandingRuleListInput = {},
): Promise<StandingRuleRecord[]> {
  const conditions = [isNull(standingRule.deletedAt)];
  if (input.domain) conditions.push(eq(standingRule.domain, input.domain));
  if (input.status) conditions.push(eq(standingRule.status, input.status));
  const rows = await repositoryQueries(db)
    .select()
    .from(standingRule)
    .where(and(...conditions))
    .orderBy(
      asc(standingRule.domain),
      asc(standingRule.priority),
      asc(standingRule.createdAt),
    );
  return liveRecords(rows);
}

/** Active rules of one domain, for a reconciler to evaluate. */
export async function loadActiveStandingRules(
  db: Database,
  domain: StandingRuleDomain,
): Promise<StandingRuleRecord[]> {
  const rows = await repositoryQueries(db)
    .select()
    .from(standingRule)
    .where(
      and(
        eq(standingRule.domain, domain),
        eq(standingRule.status, "active"),
        isNull(standingRule.deletedAt),
      ),
    )
    .orderBy(asc(standingRule.priority), asc(standingRule.createdAt));
  return liveRecords(rows);
}

async function insertRule(
  db: Database,
  values: Omit<typeof standingRule.$inferInsert, "shortcode">,
): Promise<StandingRuleRow> {
  for (let attempt = 0; attempt < SHORTCODE_ATTEMPTS; attempt += 1) {
    const [row] = await repositoryQueries(db)
      .insert(standingRule)
      .values({ ...values, shortcode: generateStandingRuleShortcode() })
      .onConflictDoNothing({ target: standingRule.shortcode })
      .returning();
    if (row) return row;
  }
  throw createAppError(
    "DUPLICATE_RECORD",
    "Could not allocate a unique standing rule code.",
  );
}

async function assertValidOutcomeReferences(
  db: Database,
  outcome: StandingRuleDraft["outcome"],
): Promise<void> {
  if (
    (outcome.domain === "finance" || outcome.domain === "purchase") &&
    outcome.spendingCategoryId
  ) {
    await resolveOrThrow(db, "spendingCategory", outcome.spendingCategoryId);
    await assertAssignableSpendingCategoryShortcode(
      db,
      outcome.spendingCategoryId,
    );
  }
}

/** Create a rule; members' rules default to `active`. */
export async function createStandingRule(
  db: Database,
  input: StandingRuleCreateInput,
  actor: ActorContext,
  options: { source?: StandingRuleSource; confidence?: number | null } = {},
): Promise<StandingRuleRecord> {
  return repositoryTransactionDatabase(db, async (db) => {
    const parsed = standingRuleCreateInputSchema.parse(input);
    const domain = assertDomainsAgree(parsed);
    await assertValidOutcomeReferences(db, parsed.outcome);
    const row = await insertRule(db, {
      domain,
      status: parsed.status,
      source: options.source ?? "member",
      priority: parsed.priority,
      label: parsed.label,
      match: parsed.match,
      outcome: parsed.outcome,
      confidence: options.confidence ?? null,
    });
    await recordRuleDecision(db, actor, row, row.status);
    return toRecordOrThrow(row);
  });
}

/** Patch a live rule's body, priority or status. */
export async function updateStandingRule(
  db: Database,
  input: StandingRuleUpdateInput,
  actor: ActorContext,
): Promise<StandingRuleRecord> {
  return repositoryTransactionDatabase(db, async (db) => {
    const existing = await findLiveRuleByShortcode(db, input.id);
    const match = input.match ?? standingRuleMatchSchema.parse(existing.match);
    const outcome =
      input.outcome ?? standingRuleOutcomeSchema.parse(existing.outcome);
    const domain = assertDomainsAgree({ match, outcome });
    if (domain !== existing.domain)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A standing rule cannot change domain; create a new rule instead.",
      );
    if (input.outcome !== undefined)
      await assertValidOutcomeReferences(db, outcome);
    const [row] = await repositoryQueries(db)
      .update(standingRule)
      .set({
        ...(input.match !== undefined && { match }),
        ...(input.outcome !== undefined && { outcome }),
        ...(input.label !== undefined && { label: input.label }),
        ...(input.priority !== undefined && { priority: input.priority }),
        ...(input.status !== undefined && { status: input.status }),
        updatedAt: new Date(),
      })
      .where(
        and(eq(standingRule.id, existing.id), isNull(standingRule.deletedAt)),
      )
      .returning();
    if (!row)
      throw createAppError(
        "REFERENCED_RECORD_MISSING",
        `Standing rule ${input.id} was not found.`,
      );
    if (input.status !== undefined && input.status !== existing.status)
      await recordRuleDecision(db, actor, row, row.status);
    return toRecordOrThrow(row);
  });
}

/** Soft-delete a rule; past outcomes it produced stay as recorded. */
export async function deleteStandingRule(
  db: Database,
  input: StandingRuleDeleteInput,
  actor: ActorContext,
): Promise<StandingRuleDeleteOutput> {
  return repositoryTransactionDatabase(db, async (db) => {
    const existing = await findLiveRuleByShortcode(db, input.id);
    const now = new Date();
    await repositoryQueries(db)
      .update(standingRule)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(eq(standingRule.id, existing.id), isNull(standingRule.deletedAt)),
      );
    await recordRuleDecision(db, actor, existing, "deleted");
    return { id: existing.shortcode, deleted: true };
  });
}

/** Promote a `proposed` rule to `active`; an already active rule is returned as is. */
export async function approveStandingRule(
  db: Database,
  input: StandingRuleApproveInput,
  actor: ActorContext,
): Promise<StandingRuleRecord> {
  return repositoryTransactionDatabase(db, async (db) => {
    const existing = await findLiveRuleByShortcode(db, input.id);
    if (existing.status === "active") return toRecordOrThrow(existing);
    if (existing.status !== "proposed")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Standing rule ${existing.shortcode} is ${existing.status}; only a proposed rule can be approved.`,
      );
    const [row] = await repositoryQueries(db)
      .update(standingRule)
      .set({ status: "active", updatedAt: new Date() })
      .where(
        and(
          eq(standingRule.id, existing.id),
          eq(standingRule.status, "proposed"),
          isNull(standingRule.deletedAt),
        ),
      )
      .returning();
    if (!row)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The standing rule could not be approved.",
      );
    await recordRuleDecision(db, actor, row, "active");
    return toRecordOrThrow(row);
  });
}

async function findLiveRuleByMatch(
  db: Database,
  domain: StandingRuleDomain,
  match: StandingRuleDraft["match"],
): Promise<StandingRuleRow | undefined> {
  const [existing] = await repositoryQueries(db)
    .select()
    .from(standingRule)
    .where(
      and(
        eq(standingRule.domain, domain),
        isNull(standingRule.deletedAt),
        sql`${standingRule.match} = ${JSON.stringify(match)}::jsonb`,
      ),
    )
    .orderBy(asc(standingRule.createdAt), asc(standingRule.id))
    .limit(1)
    .for("update");
  return existing;
}

/**
 * A member's "Save as rule": the live rule with the same `match` takes the
 * new outcome and becomes active (whatever its prior status); otherwise a new
 * active member rule is created.
 */
export async function saveMemberStandingRule(
  db: Database,
  input: StandingRuleDraft,
  actor: ActorContext,
): Promise<StandingRuleRecord> {
  return repositoryTransactionDatabase(db, async (db) => {
    const match = standingRuleMatchSchema.parse(input.match);
    const outcome = standingRuleOutcomeSchema.parse(input.outcome);
    const domain = assertDomainsAgree({ match, outcome });
    await assertValidOutcomeReferences(db, outcome);
    const existing = await findLiveRuleByMatch(db, domain, match);
    if (!existing)
      return createStandingRule(
        db,
        {
          label: input.label,
          match,
          outcome,
          priority: input.priority ?? 100,
          status: "active",
        },
        actor,
      );
    const [row] = await repositoryQueries(db)
      .update(standingRule)
      .set({
        label: input.label,
        outcome,
        status: "active",
        ...(input.priority !== undefined && { priority: input.priority }),
        updatedAt: new Date(),
      })
      .where(
        and(eq(standingRule.id, existing.id), isNull(standingRule.deletedAt)),
      )
      .returning();
    if (!row)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The standing rule could not be saved.",
      );
    if (existing.status !== "active")
      await recordRuleDecision(db, actor, row, "active");
    return toRecordOrThrow(row);
  });
}

/** Count applications of a rule (one by default). */
export async function recordStandingRuleHit(
  db: Database,
  ruleShortcode: string,
  count = 1,
): Promise<void> {
  if (count < 1) return;
  const now = new Date();
  await repositoryQueries(db)
    .update(standingRule)
    .set({
      hitCount: sql`${standingRule.hitCount} + ${count}`,
      lastMatchedAt: now,
      updatedAt: now,
    })
    .where(eq(standingRule.shortcode, ruleShortcode));
}

type ClusterRow = {
  accountShortcode: string | null;
  normalizedDescriptor: string;
  direction: "inflow" | "outflow";
  openCount: number;
  totalAmountMinor: string;
  sampleShortcode: string;
  sampleDescriptor: string;
  source: string | null;
  accountKind: string | null;
  rawDescription: string | null;
  merchant: string | null;
  providerData: unknown;
  category: string | null;
};

/**
 * Groups open, ready, unbooked statement heads by `(account,
 * normalizedDescriptor, direction)`, largest first, and names the
 * active (else proposed) finance rule that would claim each group.
 */
export async function previewStandingRuleClusters(
  db: Database,
  input: StandingRulePreviewClustersInput = {},
): Promise<StandingRuleCluster[]> {
  const parsed = standingRulePreviewClustersInputSchema.parse(input);
  const q = repositoryQueries(db);
  let accountFilter = sql``;
  if (parsed.accountId) {
    const [account] = await q
      .select({ id: financialAccount.id })
      .from(financialAccount)
      .where(
        and(
          eq(financialAccount.shortcode, parsed.accountId),
          notDeleted(financialAccount),
        ),
      )
      .limit(1);
    if (!account)
      throw createAppError(
        "REFERENCED_RECORD_MISSING",
        `Financial account ${parsed.accountId} was not found.`,
      );
    accountFilter = sql`AND o."accountId" = ${account.id}`;
  }

  const outflow = sqlEnumConstant(financeRuleDirectionSchema, "outflow");
  const inflow = sqlEnumConstant(financeRuleDirectionSchema, "inflow");
  const open = sqlEnumConstant(sourceTransactionRecordDisposition, "open");
  const ready = sqlEnumConstant(sourceOccurrenceReviewState, "ready");
  const descriptor = sql`coalesce(nullif(trim(r.merchant), ''), r."rawDescription")`;
  const normalized = sql`trim(regexp_replace(lower(${descriptor}), '[^a-z]+', ' ', 'g'))`;
  const { rows } = await q.execute<ClusterRow>(sql`
    WITH clusters AS (
      SELECT
        o."accountId",
        fa.shortcode AS "accountShortcode",
        ${normalized} AS "normalizedDescriptor",
        CASE WHEN r."amountMinor" > 0 THEN ${outflow} ELSE ${inflow} END AS direction,
        count(*)::int AS "openCount",
        sum(abs(r."amountMinor"))::text AS "totalAmountMinor",
        min(o.shortcode) AS "sampleShortcode"
      FROM "SourceTransactionRecord" o
      JOIN "SourceTransactionRecord" r
        ON r.id = o."currentObservationId" AND r."eventId" = o.id AND ${notDeleted("r")}
      LEFT JOIN "FinancialAccount" fa ON fa.id = o."accountId" AND ${notDeleted("fa")}
      WHERE o.id = o."eventId" AND o."retiredAt" IS NULL AND ${notDeleted("o")}
        AND o."acceptedTransactionId" IS NULL AND o.disposition = ${open}
        AND o."reviewState" = ${ready} AND o."withdrawnAt" IS NULL
        AND o."supersededByEventId" IS NULL AND o."replacementObservationId" IS NULL
        AND r."amountMinor" <> 0
        ${accountFilter}
      GROUP BY 1, 2, 3, 4
      ORDER BY count(*) DESC, 2 NULLS LAST, 3, 4, 7
      LIMIT ${parsed.limit}
    )
    SELECT clusters.*, ${descriptor} AS "sampleDescriptor", r.merchant, r.source,
      r."rawDescription", r."providerData", r."sourceCategory" AS category,
      fa.identity->>'kind' AS "accountKind"
    FROM clusters
    JOIN "SourceTransactionRecord" o ON o.shortcode = clusters."sampleShortcode"
    JOIN "SourceTransactionRecord" r ON r.id = o."currentObservationId" AND r."eventId" = o.id
    LEFT JOIN "FinancialAccount" fa ON fa.id = clusters."accountId" AND ${notDeleted("fa")}
    ORDER BY "openCount" DESC, "accountShortcode" NULLS LAST, "normalizedDescriptor", direction, "sampleShortcode"`);

  const ruleRows = await q
    .select()
    .from(standingRule)
    .where(
      and(
        eq(standingRule.domain, "finance"),
        inArray(standingRule.status, ["active", "proposed"]),
        isNull(standingRule.deletedAt),
      ),
    );
  const rules = liveRecords(ruleRows);
  const active = rules.filter((rule) => rule.status === "active");
  // The matcher only evaluates active rules; present proposals as active to it.
  const proposed = rules
    .filter((rule) => rule.status === "proposed")
    .map((rule) => ({ ...rule, status: "active" as const }));
  const proposedByShortcode = new Set(proposed.map((rule) => rule.shortcode));

  return rows.map((row) => {
    const candidate = {
      accountId: row.accountShortcode,
      source: row.source,
      direction: row.direction,
      descriptor: resolveRawDescription(row),
      merchant: row.merchant,
      category: row.category,
      accountKind: row.accountKind,
    };
    const rule =
      matchFinanceStandingRule(active, candidate) ??
      matchFinanceStandingRule(proposed, candidate);
    return {
      // Preview groups on the entire descriptor. The sample suffix keeps
      // distinct groups separate when the shared finance slug truncates.
      clusterKey: `${financeClusterKey({
        accountShortcode: row.accountShortcode ?? "unassigned",
        descriptor: row.normalizedDescriptor,
        direction: row.direction,
      })}:${row.sampleShortcode}`,
      accountShortcode: row.accountShortcode
        ? financialAccountShortcode.parse(row.accountShortcode)
        : null,
      normalizedDescriptor: row.normalizedDescriptor,
      sampleDescriptor: row.sampleDescriptor,
      direction: row.direction,
      openCount: row.openCount,
      totalAmountMinor: Number(row.totalAmountMinor),
      sampleShortcode: row.sampleShortcode,
      matchingRuleShortcode: rule?.shortcode ?? null,
      matchingRuleStatus: rule
        ? proposedByShortcode.has(rule.shortcode)
          ? "proposed"
          : "active"
        : null,
    };
  });
}
