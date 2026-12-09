import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { financialAccountSourceAliases } from "@cubby/schemas/financial-account";
import { parseEntityId } from "@cubby/schemas/identifiers";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  financialAccount,
  sourceTransactionRecord,
} from "~/server/db/retained-tables";
import { externalAlias } from "~/server/domains/financial-transaction/policy/statement-account";
import {
  accountAliases,
  idsFor,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { reconcileBankTransaction } from "~/server/domains/financial-transaction/repo/reconcile-bank-transaction";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { decide, changed } from "~/server/kernel/api";
import {
  indexKey,
  recordSubject,
  type Pure,
  type Reads,
} from "~/server/kernel/declare";

export const accountAliasPrefix = "work:account-alias:";
export const accountAliasKeeperField = "accountAliasKeeper";
const accountAliasCohort = "accountAliasClaim";

const accountAliasKey = z.tuple([
  z.literal("external"),
  z.string().min(1),
  z.string().min(1),
]);
const claimant = z.object({ id: z.uuid(), claims: z.array(z.json()).min(1) });
const keeper = z.object({
  source: z.string().min(1),
  value: z.string().min(1),
  claimants: z.array(claimant).min(2),
  keeperId: z.uuid(),
});

type Claimant = z.infer<typeof claimant> & {
  shortcode: string;
  acceptedCount: number;
  party: string | null;
};
export type AliasGroup = {
  key: string;
  source: string;
  value: string;
  claimants: Claimant[];
};

const groupKey = (source: string, value: string) =>
  accountAliasPrefix + externalAlias(source, value);

const aliases = sql`jsonb_array_elements(CASE
  WHEN jsonb_typeof(a."sourceAliases") = 'array' THEN a."sourceAliases"
  ELSE '[]'::jsonb END)`;

function roster(source: SQL, value: SQL) {
  return sql`SELECT a.id::text AS id, a.shortcode, a."ledgerPartyId" AS party,
    jsonb_agg(claim.entry ORDER BY claim.entry::text) AS claims
    FROM "FinancialAccount" a CROSS JOIN LATERAL ${aliases} AS claim(entry)
    WHERE ${notDeleted("a")} AND claim.entry->>'source' = ${source}
      AND claim.entry->>'externalAccountId' = ${value}
    GROUP BY a.id, a.shortcode, a."ledgerPartyId"`;
}

const isAccountAliasKey = (key: string) => {
  try {
    return accountAliasKey.safeParse(JSON.parse(key)).success;
  } catch {
    return false;
  }
};

export function discoverAccountAliasClaims(keys: readonly string[]) {
  const wanted = idsFor(keys, `index:${accountAliases.name}:`).filter(
    isAccountAliasKey,
  );
  if (!wanted.length) return null;
  return sql`SELECT ${accountAliasPrefix} || wanted.alias AS key
    FROM unnest(${textArrayParam(wanted)}) wanted(alias)
    WHERE EXISTS (
      SELECT 1 FROM "ScopeState" state
      WHERE state."scopeKind" = 'bankEvent'
        AND state."scopeKey" = ${accountAliasPrefix} || wanted.alias
        AND state.gaps <> '[]'::jsonb
    ) OR EXISTS (
      SELECT 1 FROM (${roster(sql`wanted.alias::jsonb->>1`, sql`wanted.alias::jsonb->>2`)}) claimant OFFSET 1
    )`;
}

export async function loadAccountAliasClaims(
  reads: Reads,
  keys: readonly string[],
) {
  if (!keys.length) return new Map<string, AliasGroup>();
  const requested = keys.map(
    (key) => [key, key.slice(accountAliasPrefix.length)] as const,
  );
  const rows = await reads.prepareEach<AliasGroup>(
    new Map(
      requested.map(([key, alias]) => [
        key,
        [indexKey(accountAliases.name, alias)],
      ]),
    ),
    sql`WITH wanted AS MATERIALIZED (
      SELECT key, substring(key FROM ${accountAliasPrefix.length + 1}::int)::jsonb AS alias
      FROM unnest(${textArrayParam(keys)}) wanted(key)
    )
    SELECT w.key, w.alias->>1 AS source, w.alias->>2 AS value,
      jsonb_agg(jsonb_build_object('id', claim.id, 'shortcode', claim.shortcode,
        'claims', claim.claims, 'party', claim.party, 'acceptedCount', accepted.count)
        ORDER BY claim.id) AS claimants
    FROM wanted w
    CROSS JOIN LATERAL (${roster(sql`w.alias->>1`, sql`w.alias->>2`)}) claim
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS count FROM "FinancialTransaction" ft
      WHERE ft."accountId" = claim.id::uuid AND ${notDeleted("ft")}
        -- includes-deleted: anchor event lifecycle uses retiredAt
        AND (EXISTS (
          SELECT 1 FROM "SourceTransactionRecord" o
          WHERE o.id = o."eventId" AND o."retiredAt" IS NULL AND o."acceptedTransactionId" = ft.id)
          OR EXISTS (SELECT 1 FROM "RecordKey" r
            WHERE r.entity = ${entitySchema.enum.financialTransaction} AND r."scopeKind" = 'bankEvent'
              AND r."entityId" = ft.id AND r."scopeKey" NOT LIKE 'manual:%'
              AND r."mergedAt" IS NULL AND r."rejectedAt" IS NULL))
    ) accepted
    GROUP BY w.key, w.alias HAVING count(*) > 1`,
  );
  return new Map(rows.map((row) => [row.key, row]));
}

export function declareAccountAliasGap(group: AliasGroup, c: Pure) {
  const claimants = group.claimants.map(({ id, claims }) => ({ id, claims }));
  const [first, ...rest] = group.claimants.map<KernelGapAction>((claim) => ({
    channel: "assignment",
    kind: "set",
    subject: recordSubject("financialAccount", claim.id),
    field: accountAliasKeeperField,
    label: `Keep on ${claim.shortcode} (${claim.acceptedCount} accepted)`,
    value: {
      source: group.source,
      value: group.value,
      claimants,
      keeperId: claim.id,
    },
  }));
  if (!first) return;
  c.gap.hold(`Which Account should keep this ${group.source} alias?`, {
    cause: "accountAlias.which-account-should-keep-alias",
    cohort: `${accountAliasCohort}:${group.key}`,
    holdKind: "identity_ambiguity",
    relatedSubjects: group.claimants.map(({ id }) =>
      recordSubject("financialAccount", id),
    ),
    actions: [first, ...rest],
  });
}

export async function keepAccountAlias(
  db: Database,
  actor: ActorContext,
  memberPartyId: string,
  rawAnswer: unknown,
  recordId: string,
) {
  if (actor.runId || actor.agentId?.startsWith("pi:") || !memberPartyId)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must answer this claimant group.",
    );
  const answer = keeper.parse(rawAnswer);
  await withMoneyLock(db, async (tx) => {
    const q = getDb(tx);
    const scope = {
      kind: "bankEvent",
      key: groupKey(answer.source, answer.value),
    };
    const [offer] = (
      await q.execute<{ key: string }>(sql`
      SELECT "scopeKey" AS key FROM "ScopeState"
      WHERE "scopeKind" = ${scope.kind} AND "scopeKey" = ${scope.key}
        AND "mergedIntoKey" IS NULL
        AND gaps @> ${JSON.stringify([
          {
            actions: [
              {
                field: accountAliasKeeperField,
                subject: recordSubject("financialAccount", answer.keeperId),
                value: answer,
              },
            ],
          },
        ])}::jsonb
    `)
    ).rows;
    const current = (
      await q.execute<Omit<Claimant, "acceptedCount">>(
        sql`SELECT * FROM (${roster(sql`${answer.source}`, sql`${answer.value}`)}) claim ORDER BY id`,
      )
    ).rows;
    if (
      !offer ||
      current.length < 2 ||
      current.some(({ party }) => party !== memberPartyId) ||
      !isEqual(
        current.map(({ id, claims }) => ({ id, claims })),
        answer.claimants,
      ) ||
      !current.some(({ id }) => id === recordId) ||
      !current.some(({ id }) => id === answer.keeperId)
    )
      throw createAppError(
        "MACHINERY_DECISION_NOT_OFFERED",
        "The account claims changed. Refresh the question before choosing a keeper.",
      );
    for (const claim of current) {
      if (claim.id === answer.keeperId) continue;
      const [before] = await q
        .select()
        .from(financialAccount)
        .where(
          eq(financialAccount.id, parseEntityId("financialAccount", claim.id)),
        );
      if (!before)
        throw new Error("An account claimant disappeared under the write gate");
      const sourceAliases = financialAccountSourceAliases.parse(
        before.sourceAliases.filter(
          (alias) =>
            alias.source !== answer.source ||
            alias.externalAccountId !== answer.value,
        ),
      );
      await q
        .update(financialAccount)
        .set({ sourceAliases, updatedAt: new Date() })
        .where(
          eq(financialAccount.id, parseEntityId("financialAccount", claim.id)),
        );
      await logAuditEntries(tx, actor, [
        {
          entityKind: "financialAccount",
          entityId: claim.id,
          action: "update",
          changes: {
            sourceAliases: { from: before.sourceAliases, to: sourceAliases },
          },
        },
      ]);
      await changed(tx, {
        table: financialAccount,
        ids: [claim.id],
        entity: "financialAccount",
        columns: ["sourceAliases"],
        before: [before],
        after: [{ ...before, sourceAliases }],
      });
    }
    await decide(tx, actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `bank:${scope.key}`,
        field: accountAliasKeeperField,
        value: answer,
      },
    ]);
    const waitingRecords = await q
      .select({
        id: sourceTransactionRecord.id,
        currentObservationId: sourceTransactionRecord.currentObservationId,
      })
      .from(sourceTransactionRecord)
      .where(
        and(
          eq(sourceTransactionRecord.source, answer.source),
          eq(sourceTransactionRecord.providerAccountId, answer.value),
          eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId),
          isNull(sourceTransactionRecord.acceptedTransactionId),
          isNull(sourceTransactionRecord.retiredAt),
          isNull(sourceTransactionRecord.withdrawnAt),
          notDeleted(sourceTransactionRecord),
        ),
      );
    for (const waiting of waitingRecords) {
      await reconcileBankTransaction(
        tx,
        waiting.currentObservationId ?? waiting.id,
        { actor },
      );
    }
  });
}
