import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { financialAccount } from "~/server/db/schema";
import {
  workExpenseOwners,
  workExpenseSourceOwners,
} from "~/server/domains/expense/repo/work-owners";
import { financialTransactionWorkOwners } from "~/server/domains/financial-transaction/repo/work-facts";
import {
  workImageOwners,
  workImageIsShared,
} from "~/server/domains/image/repo/work-owners";
import {
  workPurchaseOwners,
  workPurchaseSourceOwners,
} from "~/server/domains/purchase/repo/work-owners";
import { workRunReviewOwners } from "~/server/domains/run/repo/work-owners";

const accountOwners = (_id: SQL) =>
  sql`ARRAY["FinancialAccount"."ledgerPartyId"]`;
const transactionTenderOwners = (_id: SQL) =>
  sql`ARRAY(SELECT account."ledgerPartyId" FROM "FinancialAccount" account WHERE account.id = "FinancialTransaction"."accountId" AND ${notDeleted(alias(financialAccount, "account"))})`;

const owners = {
  purchase: { source: workPurchaseSourceOwners, tender: workPurchaseOwners },
  expense: { source: workExpenseSourceOwners, tender: workExpenseOwners },
  financialTransaction: {
    source: financialTransactionWorkOwners,
    tender: transactionTenderOwners,
  },
  financialAccount: { source: accountOwners, tender: accountOwners },
  image: { source: workImageOwners, shared: workImageIsShared },
  run: { source: workRunReviewOwners },
  vendorAccount: { source: () => sql`ARRAY["VendorAccount"."ledgerPartyId"]` },
  email: { source: () => sql`ARRAY["Email"."ledgerPartyId"]` },
} satisfies Partial<
  Record<
    ShortcodeEntity,
    {
      source: (id: SQL, acceptedOwners?: string) => SQL;
      tender?: (id: SQL) => SQL;
      shared?: (id: SQL) => SQL;
    }
  >
>;

type SourceOwners = Partial<
  Record<
    ShortcodeEntity,
    { source: (id: SQL) => SQL; shared?: (id: SQL) => SQL }
  >
>;

const sourceOwnersFor = (table: SourceOwners, entity: ShortcodeEntity) =>
  table[entity];

/** A variable-record source resolves the same authority as a static source. */
export const workRecordAuthority = (
  kind: SQL,
  id: SQL,
  acceptedOwners?: string,
) => {
  const tables = {
    financialAccount: "FinancialAccount",
    vendorAccount: "VendorAccount",
    email: "Email",
  };
  const scopedOwners = Object.entries(owners).map(([entity, declaration]) => {
    const table = Object.entries(tables).find(([key]) => key === entity)?.[1];
    const scope = declaration.source(id, acceptedOwners);
    return sql`WHEN ${entity} THEN ${
      table
        ? sql`(SELECT ${scope} FROM ${sql.identifier(table)} WHERE ${sql.identifier(table)}.id = ${id} AND ${notDeleted(table)})`
        : scope
    }`;
  });
  return {
    owners: sql`CASE ${kind} ${sql.join(scopedOwners, sql` `)} ELSE ARRAY[]::uuid[] END`,
    shared: sql`CASE WHEN ${kind} = ${"image"} THEN ${workImageIsShared(id)}
      ELSE NOT (${kind} = ANY(${textArrayParam(Object.keys(owners))})) END`,
  };
};

export const workSourceAuthority = (entity: ShortcodeEntity, id: SQL) => {
  const entry = sourceOwnersFor(owners, entity);
  return entry
    ? { owners: entry.source(id), shared: entry.shared?.(id) ?? false }
    : { owners: sql`ARRAY[]::uuid[]`, shared: true };
};

export const workTenderOwners = (
  entity: "purchase" | "expense" | "financialAccount" | "financialTransaction",
  id: SQL,
) => owners[entity].tender(id);
