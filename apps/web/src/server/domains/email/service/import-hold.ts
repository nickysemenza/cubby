import type { LedgerPartyId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db/database";
import type { EmailImportHold } from "~/server/domains/email/repo/import-question-policy";

/** Retired under ADR 0036: `ScopeState` email holds are replaced by `NeedsYouQuestion`. */
export async function hydrateEmailImportHolds<T>(
  _db: Database,
  _memberPartyId: LedgerPartyId | null,
  page: T,
): Promise<T> {
  return page;
}

/** Retired under ADR 0036: `ScopeState` email holds are replaced by `NeedsYouQuestion`. */
export async function readEmailImportHold(
  _db: Database,
  _memberPartyId: LedgerPartyId | null,
  _shortcode: string,
): Promise<EmailImportHold | null> {
  return null;
}
