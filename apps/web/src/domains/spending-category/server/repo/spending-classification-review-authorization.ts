import { type Database } from "~/server/db/database";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryParentDatabase as parentTransactionDatabase } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";

// Only the server's fingerprint-validated transaction can grant this capability.
// No request field or actor channel is an authorization substitute.
const reviewedDatabases = new WeakMap<
  object,
  { restoreLegacyPurchase?: string }
>();

function classificationReview(db: Database | DrizzleTransaction) {
  let current: Database | DrizzleTransaction | undefined = db;
  while (current) {
    const review =
      reviewedDatabases.get(current) ??
      reviewedDatabases.get(unwrapDb(current));
    if (review) return review;
    current = parentTransactionDatabase(current);
  }
}

export function restoresLegacyPurchase(db: Database, shortcode: string) {
  return classificationReview(db)?.restoreLegacyPurchase === shortcode;
}

export function assertReviewedSpendingClassification(
  db: Database | DrizzleTransaction,
  action: string,
): void {
  if (!classificationReview(db))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `This change moves existing Expense history. Preview it with spendingClassification.preview (action "${action}"), then apply it with spendingClassification.apply and the preview's fingerprint. On the web, use the record's Spending classification section.`,
    );
}

export async function withReviewedSpendingClassification<T>(
  db: Database,
  apply: () => Promise<T>,
  restoreLegacyPurchase?: string,
): Promise<T> {
  const client = unwrapDb(db);
  const previous = reviewedDatabases.get(client);
  reviewedDatabases.set(client, { restoreLegacyPurchase });
  try {
    return await apply();
  } finally {
    if (previous) reviewedDatabases.set(client, previous);
    else reviewedDatabases.delete(client);
  }
}
