import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import {
  mailImportSettings,
  type MailImportSettings,
  type SetMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { historyDeferredEmailSql } from "~/domains/email/server/repo/email-sql";
import { MAIL_IMPORT_SETTINGS_ID } from "~/domains/purchase-import/server/repo/mail-import-settings-sql";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { account } from "~/server/db/auth.schema";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries as getDb,
  repositoryTransactionDatabase as withTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { appSettings, email, ledgerParty } from "~/server/db/retained-tables";
import {
  requestDerivedRefresh,
  requestTargetSweep,
} from "~/server/generic/derived/repo/write-capture";

const HISTORICAL_EMAIL_QUALITY_REFRESH_LIMIT = 250;

export async function readMailImportSettings(
  db: RepositoryQueryInput,
  lock = false,
): Promise<MailImportSettings> {
  const query = getDb(db)
    .select({ metadata: appSettings.metadata })
    .from(appSettings)
    .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID));
  const [row] = lock ? await query.for("update") : await query;
  return row
    ? mailImportSettings.parse(row.metadata)
    : mailImportSettings.parse({ enabledMailboxes: [] });
}

export const mailImportEnabled = async (
  db: RepositoryQueryInput,
  mailboxId: string,
  lock = false,
) =>
  (await readMailImportSettings(db, lock)).enabledMailboxes.includes(mailboxId);

export async function setMailImport(
  db: Database,
  input: SetMailImportInput,
): Promise<MailImportSettings> {
  return withTransactionDatabase(db, async (tx) => {
    await getDb(tx)
      .insert(appSettings)
      .values({
        id: MAIL_IMPORT_SETTINGS_ID,
        metadata: { enabledMailboxes: [] },
      })
      .onConflictDoNothing();
    const [row] = await getDb(tx)
      .select({ metadata: appSettings.metadata })
      .from(appSettings)
      .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID))
      .for("update");
    const current = mailImportSettings.parse(row?.metadata);
    const others = current.enabledMailboxes.filter(
      (id) => id !== input.mailboxId,
    );
    const next = {
      ...current,
      enabledMailboxes: input.enabled
        ? [...others, input.mailboxId].sort()
        : others,
    };
    await getDb(tx)
      .update(appSettings)
      .set({ metadata: next, updatedAt: new Date() })
      .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID));
    return next;
  });
}

export async function setHistoricalMailImport(db: Database, enabled: boolean) {
  await withTransactionDatabase(db, async (tx) => {
    await getDb(tx)
      .insert(appSettings)
      .values({
        id: MAIL_IMPORT_SETTINGS_ID,
        metadata: { enabledMailboxes: [] },
      })
      .onConflictDoNothing();
    const settings = await readMailImportSettings(tx, true);
    const historyEnabledAt = enabled
      ? (settings.historyEnabledAt ?? new Date().toISOString())
      : null;
    if (historyEnabledAt !== settings.historyEnabledAt) {
      await getDb(tx)
        .update(appSettings)
        .set({
          metadata: { ...settings, historyEnabledAt },
          updatedAt: new Date(),
        })
        .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID));
      const affected = await getDb(tx)
        .select({ id: email.id })
        .from(email)
        .where(historyDeferredEmailSql())
        .limit(HISTORICAL_EMAIL_QUALITY_REFRESH_LIMIT + 1);
      if (affected.length > HISTORICAL_EMAIL_QUALITY_REFRESH_LIMIT) {
        await requestTargetSweep(tx, "email.dataQuality");
      } else if (affected.length > 0) {
        await requestDerivedRefresh(tx, {
          table: "Email",
          ids: affected.map((row) => row.id),
        });
      }
    }
  });
}

export type ReceiptLookupConnectionsOptions = {
  lock?: boolean;
  partyIds?: readonly LedgerPartyId[];
  lockParty?: boolean;
};

export async function receiptLookupConnections(
  db: RepositoryQueryInput,
  mailboxId?: string,
  lockOrOptions: boolean | ReceiptLookupConnectionsOptions = false,
) {
  const options =
    typeof lockOrOptions === "boolean"
      ? { lock: lockOrOptions }
      : lockOrOptions;
  const lock = options.lock ?? false;
  const lockParty = options.lockParty ?? true;
  if (options.partyIds && options.partyIds.length === 0) return [];
  const query = getDb(db)
    .select({
      connectionId: account.id,
      mailboxId: account.accountId,
      userId: account.userId,
      ledgerPartyId: ledgerParty.id,
      name: ledgerParty.name,
      scope: account.scope,
    })
    .from(account)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.userId, account.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        eq(account.providerId, "google"),
        isNotNull(ledgerParty.userId),
        mailboxId === undefined ? undefined : eq(account.accountId, mailboxId),
        options.partyIds === undefined
          ? undefined
          : inArray(ledgerParty.id, options.partyIds),
      ),
    )
    .orderBy(ledgerParty.name, account.accountId);
  if (!lock) return await query;
  return lockParty
    ? await query.for("share", { of: [ledgerParty, account] })
    : await query.for("share", { of: account });
}

export function supportsReceiptLookup(connection: { scope: string | null }) {
  return (
    connection.scope?.split(/[\s,]+/u).includes(GMAIL_READONLY_SCOPE) ?? false
  );
}

export async function setHouseholdReceiptLookup(
  db: Database,
  input: SetMailImportInput,
  owner: { userId: UserId; ledgerPartyId: LedgerPartyId },
): Promise<void> {
  await withTransactionDatabase(db, async (tx) => {
    // Follow the global LedgerParty -> AppSettings -> account lock order so
    // toggling receipt lookup never inverts against mail import admission or
    // household receipt lookups.
    const [party] = await getDb(tx)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.id, owner.ledgerPartyId),
          eq(ledgerParty.userId, owner.userId),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      )
      .for("share");
    if (!party)
      throw new Error("This Gmail mailbox is not connected to this member.");
    await getDb(tx)
      .insert(appSettings)
      .values({
        id: MAIL_IMPORT_SETTINGS_ID,
        metadata: { enabledMailboxes: [] },
      })
      .onConflictDoNothing();
    const current = await readMailImportSettings(tx, true);
    const [connection, duplicate] = await receiptLookupConnections(
      tx,
      input.mailboxId,
      { lock: true, partyIds: [owner.ledgerPartyId], lockParty: false },
    );
    if (
      !connection ||
      duplicate ||
      connection.userId !== owner.userId ||
      connection.ledgerPartyId !== owner.ledgerPartyId ||
      (input.enabled && !supportsReceiptLookup(connection))
    )
      throw new Error("This Gmail mailbox is not connected to this member.");
    const granted = new Set(current.householdReceiptLookupConnections);
    if (input.enabled) granted.add(connection.connectionId);
    else granted.delete(connection.connectionId);
    await getDb(tx)
      .update(appSettings)
      .set({
        metadata: {
          ...current,
          householdReceiptLookupConnections: [...granted].sort(),
        },
        updatedAt: new Date(),
      })
      .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID));
  });
}
