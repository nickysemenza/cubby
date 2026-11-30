/**
 * The owner evidence for mail attribution: the Email's owner LedgerParty with
 * its linked sign-in address and its connected Gmail profile addresses, plus
 * the household's other live members and their sign-in addresses, and
 * whether each of those members runs Mail import on a connected mailbox.
 */
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import * as Sentry from "@sentry/tanstackstart-react";
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { scrubbedError } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import { account, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";
import { readMailImportSettings } from "~/server/domains/purchase-import/repo/mail-import-settings";
import type { MailOwnerContext } from "~/server/domains/purchase-import/repo/mail-owner-types";

import { gmailOAuthConfigured, gmailProviderForUser } from "./gmail/provider";

// A Google account's address never changes under its id; a failed read is
// not cached so the next judgment retries it.
const profileAddresses = new Map<string, string>();

type ProfileRead = { address: string } | { warning: string };

/** A connected mailbox's own address, or why it could not be read. */
const readGmailProfileAddress = async (
  db: Database,
  {
    userId,
    mailboxId,
    readOnly,
  }: { userId: string; mailboxId: string; readOnly?: boolean },
): Promise<ProfileRead> => {
  const cached = profileAddresses.get(mailboxId);
  if (cached) return { address: cached };
  const unread = (reason: string): ProfileRead => ({
    warning: `Gmail profile address for mailbox ${mailboxId} unavailable (${reason}); owner addresses fall back to the sign-in email`,
  });
  if (!gmailOAuthConfigured()) return unread("Google OAuth is not configured");
  try {
    const provider = await gmailProviderForUser(db, userId, mailboxId, {
      readOnly,
    });
    const address = (await provider.getProfile()).emailAddress?.trim();
    if (!address) return unread("the profile has no emailAddress");
    if (!readOnly) profileAddresses.set(mailboxId, address);
    return { address };
  } catch (error) {
    // Attribution proceeds on the sign-in address; the failure stays visible.
    // Upstream bodies can carry tokens, so only the scrubbed copy leaves.
    const captured = scrubbedError(error);
    Sentry.captureException(captured);
    return unread(captured.message);
  }
};

export async function readMailOwnerEvidence(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    mailboxIds: readonly string[];
    readOnly?: boolean;
  },
): Promise<MailOwnerContext> {
  const database = getDb(db);
  const parties = await database
    .select({
      id: ledgerParty.id,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
      userId: ledgerParty.userId,
      email: user.email,
    })
    .from(ledgerParty)
    .leftJoin(user, eq(user.id, ledgerParty.userId))
    .where(notDeleted(ledgerParty));
  const owner = parties.find((party) => party.id === input.ledgerPartyId);
  if (!owner) return { evidence: null, warnings: [] };
  const mailboxes =
    owner.userId && input.mailboxIds.length
      ? await database
          .select({ mailboxId: account.accountId, userId: account.userId })
          .from(account)
          .where(
            and(
              eq(account.userId, owner.userId),
              eq(account.providerId, "google"),
              isNotNull(account.refreshToken),
              inArray(account.accountId, [...new Set(input.mailboxIds)]),
            ),
          )
      : [];
  const profiles = await Promise.all(
    mailboxes.map((mailbox) =>
      readGmailProfileAddress(db, { ...mailbox, readOnly: input.readOnly }),
    ),
  );
  const others = parties.filter(
    (party) => party.id !== owner.id && party.kind === "member",
  );
  const otherUsers = others.flatMap((party) =>
    party.userId ? [party.userId] : [],
  );
  const { enabledMailboxes } = await readMailImportSettings(db);
  const importing = new Set(
    otherUsers.length && enabledMailboxes.length
      ? (
          await database
            .select({ userId: account.userId })
            .from(account)
            .where(
              and(
                inArray(account.userId, otherUsers),
                eq(account.providerId, "google"),
                isNotNull(account.refreshToken),
                inArray(account.accountId, enabledMailboxes),
              ),
            )
        ).map((row) => row.userId)
      : [],
  );
  return {
    evidence: {
      owner: {
        name: owner.name,
        addresses: [
          ...(owner.email ? [owner.email] : []),
          ...profiles.flatMap((read) =>
            "address" in read ? [read.address] : [],
          ),
        ],
      },
      householdMembers: others.map((party) => ({
        name: party.name,
        addresses: party.email ? [party.email] : [],
      })),
    },
    members: others.map((party) => ({
      partyId: party.id,
      name: party.name,
      addresses: party.email ? [party.email] : [],
      mailImport: party.userId !== null && importing.has(party.userId),
    })),
    warnings: profiles.flatMap((read) =>
      "warning" in read ? [read.warning] : [],
    ),
  };
}
