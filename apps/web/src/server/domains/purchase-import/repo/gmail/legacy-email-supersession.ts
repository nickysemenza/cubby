import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { email as emailTable } from "~/server/db/schema";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/server/domains/purchase-import/repo/mail-source-identity";

/** Migrated rows carry `legacy:<ledgerPartyId>` because their mailbox was unknown. */
const LEGACY_MAILBOX_PREFIX = "legacy:";

/**
 * A current mailbox's copy supersedes the migrated legacy row of the same
 * message, which no sync writes again: a pending one is excluded. Rows held
 * for historical ownership review stay as they are.
 */
export async function supersedeLegacyEmail(
  tx: DrizzleTransaction,
  input: { ledgerPartyId: string; mailboxId: string; messageId: string },
) {
  return supersedeLegacyEmails(tx, {
    ledgerPartyId: input.ledgerPartyId,
    mailboxId: input.mailboxId,
    messageIds: [input.messageId],
  });
}

/** Set-based legacy supersession for a batch of newly observed mailbox messages. */
export async function supersedeLegacyEmails(
  tx: DrizzleTransaction,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageIds: readonly string[];
  },
) {
  if (
    !input.messageIds.length ||
    input.mailboxId.startsWith(LEGACY_MAILBOX_PREFIX)
  )
    return false;
  const superseded = await tx
    .update(emailTable)
    .set({ status: "excluded", updatedAt: new Date() })
    .where(
      and(
        eq(
          emailTable.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(emailTable.provider, "gmail"),
        // Migration 0025 wrote exactly `legacy:<ledgerPartyId>`; an exact key
        // uses the mailbox/message index instead of scanning the party.
        eq(
          emailTable.mailboxId,
          `${LEGACY_MAILBOX_PREFIX}${input.ledgerPartyId}`,
        ),
        inArray(emailTable.messageId, [...input.messageIds]),
        eq(emailTable.status, "pending"),
        isNull(emailTable.deletedAt),
        or(
          isNull(emailTable.classificationVersion),
          ne(
            emailTable.classificationVersion,
            HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
          ),
        ),
      ),
    )
    .returning({ id: emailTable.id });
  await emitEmailRunAssignment(
    tx,
    superseded.map(({ id }) => id),
  );
  return superseded.length > 0;
}
