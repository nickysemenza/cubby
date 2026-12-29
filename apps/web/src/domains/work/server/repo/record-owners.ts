import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  workExpenseOwners,
  workExpenseSourceOwners,
} from "~/domains/expense/server/repo/work-owners";
import { financialTransactionWorkOwners } from "~/domains/financial-transaction/server/repo/work-facts";
import {
  workImageOwners,
  workImageIsShared,
} from "~/domains/image/server/repo/work-owners";
import {
  workPurchaseOwners,
  workPurchaseSourceOwners,
} from "~/domains/purchase/server/repo/work-owners";
import { workRunReviewOwners } from "~/domains/run/server/repo/work-owners";
import { notDeleted } from "~/server/db/helpers/predicates";
import { financialAccount } from "~/server/db/schema";

const accountOwners = (_id: SQL) =>
  sql`ARRAY["FinancialAccount"."ledgerPartyId"]`;
const transactionTenderOwners = (_id: SQL) =>
  sql`ARRAY(SELECT account."ledgerPartyId" FROM "FinancialAccount" account WHERE account.id = "FinancialTransaction"."accountId" AND ${notDeleted(alias(financialAccount, "account"))})`;

export const workRecordOwners = {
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
  inventorySet: { source: () => sql`ARRAY["InventorySet"."authorMemberId"]` },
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

export const workTenderOwners = (
  entity: "purchase" | "expense" | "financialAccount" | "financialTransaction",
  id: SQL,
) => workRecordOwners[entity].tender(id);
