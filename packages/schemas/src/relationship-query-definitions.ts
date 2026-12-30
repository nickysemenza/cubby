/** Read-only associations whose evidence is not one foreign-key path. */
const definition = <
  const Key extends string,
  const Source extends string,
  const Target extends string,
>(
  key: Key,
  source: Source,
  target: Target,
  history = false,
) => ({ key, source, target, kind: key, history });

const relationshipQueryDefinitions = [
  definition("imageLeaseDevice", "imageJob", "device"),
  definition("mealSourceMeals", "meal", "meal"),
  definition("purchaseEmails", "purchase", "email"),
  definition("vendorEmails", "vendor", "email"),
  definition("vendorAccountEmails", "vendorAccount", "email"),
  definition("memberPurchases", "ledgerParty", "purchase"),
  definition("acquiredInventory", "purchase", "inventory"),
  definition(
    "sourceObservationAccount",
    "sourceTransactionRecord",
    "financialAccount",
  ),
  definition(
    "sourceObservationWithdrawal",
    "sourceTransactionRecord",
    "transactionImport",
  ),
  definition(
    "sourceObservationSuccessor",
    "sourceTransactionRecord",
    "sourceTransactionRecord",
  ),
  definition(
    "transactionSourceRecords",
    "financialTransaction",
    "sourceTransactionRecord",
  ),
  definition(
    "reviewedEmailTransactions",
    "email",
    "financialTransaction",
    true,
  ),
  definition("reviewedEmailAccounts", "email", "financialAccount", true),
];

/** Endpoints derive from the executable query roster. */
type QueryDefinition = (typeof relationshipQueryDefinitions)[number];
export type RelationshipQueryKey = QueryDefinition["key"];
export type RelationshipQuerySource<K extends RelationshipQueryKey> = Extract<
  QueryDefinition,
  { key: K }
>["source"];
export type RelationshipQueryTarget<K extends RelationshipQueryKey> = Extract<
  QueryDefinition,
  { key: K }
>["target"];

export const relationshipQueryDefinition = (key: string) => {
  const found = relationshipQueryDefinitions.find((item) => item.key === key);
  if (!found) throw new Error(`Unknown relationship query ${key}`);
  return found;
};
