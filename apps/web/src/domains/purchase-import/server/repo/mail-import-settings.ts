import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import {
  mailImportControlsMetadata,
  mailImportSettings,
  type MailImportSettings,
  type MailSourceChange,
  type SetHouseholdReceiptLookupInput,
  type SetMailImportInput,
} from "@cubby/schemas/mail-import-settings";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { account } from "~/server/db/auth.schema";
import {
  historyDeferredEmailSql,
  MAIL_IMPORT_SETTINGS_ID,
} from "~/server/db/computed/mail-history";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries as getDb,
  repositoryTransactionDatabase as withTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { appSettings, email, ledgerParty } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import {
  requestDerivedRefresh,
  requestTargetSweep,
} from "~/server/generic/derived/repo/write-capture";

const HISTORICAL_EMAIL_QUALITY_REFRESH_LIMIT = 250;
const MAIL_IMPORT_CONTROLS_ID = "2ac935c1-a30a-4f15-b9d6-b17ecbb54b57";
const mailSettingsId = eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID);
const controlsRow = alias(appSettings, "mailImportControls");
// A previous worker can save the same switch values in the same millisecond.
// The row's writing transaction distinguishes those saves too.
const settingsRevision = sql<string>`extract(epoch from ${appSettings.updatedAt})::text || '/' || ${appSettings}.xmin::text`;

function validateSourceChange(
  enabled: boolean,
  wasEnabled: boolean,
  current: { revision: string; pauseReason: string | null } | undefined,
  change: MailSourceChange | undefined,
) {
  if (!change) return;
  if ((current?.revision ?? null) !== change.revision || enabled === wasEnabled)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The source setting changed. Refresh it and try again.",
    );
  if (change.intent === "pause" ? enabled : !enabled || !current?.pauseReason)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The source has no matching pause to undo.",
    );
}

function newMailControlRevision() {
  return `mail_${crypto.randomUUID().replaceAll("-", "")}`;
}

export async function readMailImportSettings(
  db: RepositoryQueryInput,
  lock = false,
): Promise<MailImportSettings> {
  const query = getDb(db)
    .select({ metadata: appSettings.metadata, controls: controlsRow.metadata })
    .from(appSettings)
    .leftJoin(
      controlsRow,
      and(
        eq(controlsRow.id, MAIL_IMPORT_CONTROLS_ID),
        eq(sql`${controlsRow.metadata}->>'settingsRevision'`, settingsRevision),
      ),
    )
    .where(mailSettingsId);
  const [row] = lock
    ? await query.for("update", { of: appSettings })
    : await query;
  const settings = mailImportSettings.parse(
    row ? row.metadata : { enabledMailboxes: [] },
  );
  return row?.controls
    ? { ...settings, ...mailImportControlsMetadata.parse(row.controls) }
    : settings;
}

export const mailImportEnabled = async (
  db: RepositoryQueryInput,
  mailboxId: string,
  lock = false,
) =>
  (await readMailImportSettings(db, lock)).enabledMailboxes.includes(mailboxId);

async function lockMailImportSettings(db: Database) {
  await getDb(db)
    .insert(appSettings)
    .values({ id: MAIL_IMPORT_SETTINGS_ID, metadata: { enabledMailboxes: [] } })
    .onConflictDoNothing();
  await getDb(db)
    .select({ id: appSettings.id })
    .from(appSettings)
    .where(mailSettingsId)
    .for("update");
  // Read both rows after acquiring the lock. A joined locking read could see
  // an older controls row if it had to wait for a concurrent write to commit.
  return readMailImportSettings(db);
}

async function writeMailImportSettings(
  tx: Database,
  { mailboxControls, historyControl, ...settings }: MailImportSettings,
) {
  const [row] = await getDb(tx)
    .update(appSettings)
    .set({ metadata: settings, updatedAt: new Date() })
    .where(mailSettingsId)
    .returning({ settingsRevision });
  if (!mailboxControls && !historyControl) return;
  const metadata = {
    settingsRevision: row!.settingsRevision,
    ...(mailboxControls && { mailboxControls }),
    ...(historyControl && { historyControl }),
  };
  await getDb(tx)
    .insert(appSettings)
    .values({ id: MAIL_IMPORT_CONTROLS_ID, metadata })
    .onConflictDoUpdate({
      target: appSettings.id,
      set: { metadata, updatedAt: new Date() },
    });
}

type CheckMailSourceReview = (
  tx: Database,
  settings: MailImportSettings,
) => Promise<void>;

export async function setMailImport(
  db: Database,
  input: SetMailImportInput,
  checkReview?: CheckMailSourceReview,
): Promise<MailImportSettings> {
  return withTransactionDatabase(db, async (tx) => {
    const current = await lockMailImportSettings(tx);
    const change = input.sourceControl;
    validateSourceChange(
      input.enabled,
      current.enabledMailboxes.includes(input.mailboxId),
      current.mailboxControls?.[input.mailboxId],
      change,
    );
    await checkReview?.(tx, current);
    const others = current.enabledMailboxes.filter(
      (id) => id !== input.mailboxId,
    );
    const next = {
      ...current,
      enabledMailboxes: input.enabled
        ? [...others, input.mailboxId].sort()
        : others,
      mailboxControls: {
        ...current.mailboxControls,
        [input.mailboxId]: {
          revision: newMailControlRevision(),
          pauseReason: change?.intent === "pause" ? change.reason : null,
        },
      },
    };
    await writeMailImportSettings(tx, next);
    return next;
  });
}

export async function setHistoricalMailImport(
  db: Database,
  enabled: boolean,
  change?: MailSourceChange,
  checkReview?: CheckMailSourceReview,
) {
  await withTransactionDatabase(db, async (tx) => {
    const settings = await lockMailImportSettings(tx);
    validateSourceChange(
      enabled,
      settings.historyEnabledAt !== null,
      settings.historyControl,
      change,
    );
    await checkReview?.(tx, settings);
    let historyEnabledAt = enabled
      ? (settings.historyEnabledAt ?? new Date().toISOString())
      : null;
    if (change?.intent === "undo") {
      const previousEnabledAt = settings.historyControl?.previousEnabledAt;
      if (!previousEnabledAt)
        throw createAppError(
          "MAIL_REQUEST_REFUSED",
          "The previous mail history setting could not be verified.",
        );
      historyEnabledAt = previousEnabledAt;
    }
    await writeMailImportSettings(tx, {
      ...settings,
      historyEnabledAt,
      historyControl: {
        revision: newMailControlRevision(),
        pauseReason: change?.intent === "pause" ? change.reason : null,
        previousEnabledAt:
          change?.intent === "pause" ? settings.historyEnabledAt : null,
      },
    });
    if (historyEnabledAt !== settings.historyEnabledAt) {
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

type ReceiptLookupConnectionsOptions = {
  lock?: boolean;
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
      ),
    )
    .orderBy(ledgerParty.name, account.accountId, account.id);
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
  input: SetHouseholdReceiptLookupInput,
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
    const current = await lockMailImportSettings(tx);
    const [connection, duplicate] = await receiptLookupConnections(
      tx,
      input.mailboxId,
      { lock: true, lockParty: false },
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
    await writeMailImportSettings(tx, {
      ...current,
      householdReceiptLookupConnections: [...granted].sort(),
    });
  });
}
