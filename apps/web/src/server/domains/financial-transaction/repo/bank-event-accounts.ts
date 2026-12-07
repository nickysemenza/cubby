import { entitySchema } from "@cubby/schemas/entity-core";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import { notDeleted } from "~/server/db/helpers/predicates";
import { manualEntry } from "~/server/db/kernel-schema";
import {
  financialAccount,
  ledgerParty,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  deduplicateSourceAliases,
  descriptionAlias,
  descriptorLast4,
  externalAlias,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import { ownAccountNameKey } from "~/server/domains/transaction-import/policy/statement-transaction-kind";
import { standingFactKey } from "~/server/domains/work/repo/standing-facts";
import { defineReadIndex, type ScopeReads } from "~/server/kernel/declare";

import {
  accountAliases,
  accountCore,
  amountDayValue,
  merchantNameCandidatesSql,
} from "./money-read-indexes";

/** Merchant history uses the statement key; the load keeps live accounts. */
export const manualHistory = defineReadIndex(manualEntry, {
  name: "manualTransaction.merchant",
  values: (row) => {
    const p = row.payload;
    return row.entity === "financialTransaction" &&
      p &&
      typeof p === "object" &&
      !Array.isArray(p) &&
      typeof p.merchant === "string"
      ? [statementMerchantKey(p.merchant)]
      : [];
  },
  where: (values) =>
    sql`${manualEntry.entity} = ${sqlEnumConstant(entitySchema, "financialTransaction")}
      AND (${manualEntry.payload}->>'merchant') IS NOT NULL
      AND ${merchantNameCandidatesSql(sql`${manualEntry.payload}->>'merchant'`, values)}`,
});

export const observationAmounts = defineReadIndex(sourceTransactionRecord, {
  name: "observation.amountDay",
  values: (row) => [amountDayValue(row.providerAmount, row.statementDate)],
  where: (
    values,
  ) => sql`EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(
    values.map((value) => {
      const [amount, date] = value.split(":");
      return { amount, date };
    }),
  )}::jsonb) AS v(amount bigint,date date) WHERE ${sourceTransactionRecord.statementDate}=v.date
    AND ${sourceTransactionRecord.providerAmount} IN (v.amount,-v.amount))`,
});

export const statementCards = defineReadIndex(financialAccount, {
  name: "financialAccount.statementCard",
  routesUntilAccepted: "financialTransaction",
  values: (row) =>
    row.deletedAt
      ? []
      : uniq([
          ...row.cardNumbers.map((card) => card.last4),
          ...row.sourceAliases.flatMap((alias) => {
            const digits = descriptorLast4(alias.alias);
            return digits ? [digits] : [];
          }),
          ...[descriptorLast4(row.name)].filter(
            (digits): digits is string => digits !== null,
          ),
        ]),
  project: () => null,
  where: () => notDeleted(financialAccount),
});

export const transferNames = defineReadIndex(financialAccount, {
  name: "financialAccount.transferName",
  routesUntilAccepted: "financialTransaction",
  values: (row) =>
    !row.deletedAt &&
    (row.identity.kind === "bank_account" ||
      row.identity.kind === "stored_value")
      ? [row.name, ...row.sourceAliases.map((alias) => alias.alias)]
          .map(ownAccountNameKey)
          .filter((name) => name.length >= 3)
      : [],
  project: () => null,
  where: () => notDeleted(financialAccount),
});

export type Account = typeof financialAccount.$inferSelect & {
  ledgerParty: typeof ledgerParty.$inferSelect | null;
  vendorName: string | null;
  vendorAliases: string[] | null;
  /** The issuer a last-four match must see named in the descriptor. */
  institutions: string[];
};

/**
 * The live roster with the source aliases the alias index read for this row:
 * the matcher applies its alias rules, provider-account conflicts included,
 * to exactly the aliases the scope depends on.
 */
export const withReadAliases = (
  accounts: readonly Account[],
  aliasAccounts: readonly (typeof financialAccount.$inferSelect)[],
) =>
  accounts.map((account) => ({
    ...account,
    sourceAliases: deduplicateSourceAliases(
      aliasAccounts.find((candidate) => candidate.id === account.id)
        ?.sourceAliases ?? [],
    ),
  }));

export const statementRow = (
  observation: Pick<
    typeof sourceTransactionRecord.$inferSelect,
    | "source"
    | "accountDescriptor"
    | "providerAccountId"
    | "statementDate"
    | "providerData"
  >,
) => ({
  source: observation.source,
  descriptor: observation.accountDescriptor,
  providerAccountId: statementProviderAccountId(
    observation.source,
    observation.providerAccountId,
    observation.providerData,
  ),
  date: observation.statementDate,
});

export const observationAliasKey = (row: ReturnType<typeof statementRow>) =>
  standingFactKey("statementAccountAlias", row);

/**
 * Lookup keys for `accountAliases`: include both the external account id and
 * descriptor keys when present so an unregistered providerAccountId can still
 * find and match a descriptor-only alias or detect an external-id conflict.
 */
const observationAliasKeys = (row: ReturnType<typeof statementRow>) =>
  uniq(
    [
      row.providerAccountId
        ? externalAlias(row.source, row.providerAccountId)
        : null,
      row.descriptor.trim()
        ? descriptionAlias(row.source, row.descriptor)
        : null,
    ].filter((key): key is string => key !== null),
  );

export async function matchingAccounts(
  scoped: ScopeReads,
  current: ReturnType<typeof statementRow> | null,
) {
  const lastFour = current && descriptorLast4(current.descriptor);
  const [aliases, cards] = await Promise.all([
    scoped.lookup(
      financialAccount,
      accountAliases,
      current ? observationAliasKeys(current) : [],
    ),
    scoped.lookup(financialAccount, statementCards, lastFour ? [lastFour] : []),
  ]);
  return { aliases, cards };
}

export async function accountInputs(
  scoped: ScopeReads,
  ids: readonly string[],
): Promise<Account[]> {
  const rows = await scoped.lookup(
    financialAccount,
    accountCore,
    uniq([...ids]),
  );
  const [providers, parties] = await Promise.all([
    scoped.rows(
      vendor,
      rows.flatMap((row) =>
        row.providerVendorId ? [row.providerVendorId] : [],
      ),
    ),
    scoped.rows(
      ledgerParty,
      rows.flatMap((row) => (row.ledgerPartyId ? [row.ledgerPartyId] : [])),
    ),
  ]);
  return rows.map((row) => {
    const provider = providers.get(row.providerVendorId ?? "");
    const issuer = provider && !provider.deletedAt ? provider : null;
    return {
      ...row,
      ledgerParty: row.ledgerPartyId
        ? (parties.get(row.ledgerPartyId) ?? null)
        : null,
      vendorName: row.identity.kind === "loan" ? (issuer?.name ?? null) : null,
      vendorAliases:
        row.identity.kind === "loan" ? (issuer?.aliases ?? null) : null,
      institutions: issuer ? [issuer.name, ...issuer.aliases] : [],
    };
  });
}
