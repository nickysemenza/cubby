import type { ActorContext } from "@cubby/schemas/context";
import {
  emailImportInput,
  emailImportOut,
  type EmailImportInput,
  type EmailPurchaseDecisionInput,
} from "@cubby/schemas/email-actions";
import {
  parseShortcodeFor,
  runEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { groupBy, uniq } from "es-toolkit";

import { decideEmailPurchase } from "~/domains/email/server/repo/email-purchase-decision";
import {
  currentMemberLedgerParty,
  type CurrentParty,
} from "~/domains/ledger-party/server/repo/current-member-party";
import { assertDirectMember } from "~/domains/ledger-party/server/repo/target-member";
import { hasRetainedEmailImportContent } from "~/domains/purchase-import/server/repo/email-content";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  email as emailTable,
  orderMail,
  run,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { startMailImport } from "./mail-import-run";

type ImportPorts = { launch?: typeof startMailImport };

/** A member's choice about one link. When it answers Cubby's question, the
 * Email goes through the normal import again. */
export async function answerEmailPurchase(
  db: Database,
  input: EmailPurchaseDecisionInput,
  actor: ActorContext,
  ports: ImportPorts = {},
) {
  const { decided, isAnswered } = await decideEmailPurchase(db, input, actor);
  if (isAnswered)
    await startEmailImport(
      db,
      { items: [{ id: decided.id, expectedChecksum: input.expectedChecksum }] },
      actor,
      ports,
    ).catch((error: unknown) => {
      throw createAppError(
        "WRITE_COMMITTED_READBACK_FAILED",
        "Your answer is saved, but the import did not start. Press Reprocess email to start it.",
        error,
      );
    });
  return decided;
}

type SelectedEmail = EmailImportInput["items"][number];

/**
 * The selected Emails as import sources, in selection order. Refuses the whole
 * selection when any Email is ineligible for this caller.
 */
async function readImportSources(
  db: Database,
  items: readonly SelectedEmail[],
  actor: ActorContext,
) {
  const selected = await getDb(db)
    .select({
      email: emailTable,
      hasRetainedText: orderMail.hasRetainedText,
      rawChecksum: orderMail.rawChecksum,
      ownerUserId: ledgerParty.userId,
    })
    .from(emailTable)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, emailTable.ledgerPartyId),
        eq(ledgerParty.kind, "member"),
        isNotNull(ledgerParty.userId),
        notDeleted(ledgerParty),
      ),
    )
    .leftJoin(orderMail, eq(orderMail.id, emailTable.orderMailId))
    .where(
      and(
        inArray(
          emailTable.shortcode,
          items.map((item) => parseShortcodeFor("email", item.id)),
        ),
        notDeleted(emailTable),
      ),
    );
  const sources = [];
  for (const item of items) {
    const row = selected.find(
      (candidate) => candidate.email.shortcode === item.id,
    );
    if (!row?.ownerUserId)
      throw createAppError(
        "EMAIL_NOT_FOUND",
        `${item.id} was not found for a household member.`,
      );
    const email = row.email;
    if (
      email.checksum !== item.expectedChecksum ||
      row.rawChecksum !== item.expectedChecksum
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        `${item.id} evidence changed; refresh before importing.`,
      );
    // Relevance review stays with the owner, so only they can import an Email
    // that is not settled as related.
    const isRelevant =
      row.ownerUserId === actor.userId
        ? email.classification !== "unrelated"
        : email.classification === "related";
    if (!isRelevant || ["deleted", "excluded"].includes(email.status))
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        `${item.id} needs a relevance resolution before importing.`,
      );
    if (
      !email.orderMailId ||
      !(await hasRetainedEmailImportContent(
        getDb(db),
        email.orderMailId,
        row.hasRetainedText,
      ))
    )
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        `${item.id} content is unavailable; retrieve and reclassify its original first.`,
      );
    sources.push({
      emailId: email.id,
      ledgerPartyId: email.ledgerPartyId,
      ownerUserId: row.ownerUserId,
      orderMailId: email.orderMailId,
      checksum: item.expectedChecksum,
    });
  }
  return sources;
}

type ImportSource = Awaited<ReturnType<typeof readImportSources>>[number];

const callerIsNotMember = () =>
  createAppError(
    "HOUSEHOLD_MEMBER_REQUIRED",
    "Importing an Email requires a household member.",
  );

/**
 * Lock the caller and every owner, then every Email, each in id order.
 * Admission takes the owner and Email locks one owner at a time, so two mixed
 * selections would otherwise deadlock. Admission locks no holder Run, so this
 * inverts no Run-first writer. A caller whose login was unlinked while this
 * waited is refused.
 */
async function lockImportSources(
  tx: Database,
  sources: readonly ImportSource[],
  actor: ActorContext,
  caller: CurrentParty,
) {
  const client = getDb(tx);
  // The bound admission sets for itself.
  await client.execute(sql`SELECT set_config('lock_timeout', '2000', true)`);
  await client
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      inArray(
        ledgerParty.id,
        uniq([caller.id, ...sources.map((source) => source.ledgerPartyId)]),
      ),
    )
    .orderBy(asc(ledgerParty.id))
    .for("no key update");
  // A login moved to another party is refused too: that party is not locked.
  if ((await currentMemberLedgerParty(tx, actor))?.id !== caller.id)
    throw callerIsNotMember();
  await client
    .select({ id: emailTable.id })
    .from(emailTable)
    .where(
      inArray(
        emailTable.id,
        sources.map((source) => source.emailId),
      ),
    )
    .orderBy(asc(emailTable.id))
    .for("update");
}

/**
 * The launched Runs in the caller's selection order: each Email's own Run, or
 * for an Email that names none, its owner's launched Runs no selected Email
 * holds. Remaining launched Runs follow.
 */
async function runsInSelectionOrder(
  tx: Database,
  sources: readonly ImportSource[],
  launched: ReadonlyMap<string, readonly RunId[]>,
) {
  const rows = await getDb(tx)
    .select({ id: emailTable.id, runId: emailTable.runId })
    .from(emailTable)
    .where(
      inArray(
        emailTable.id,
        sources.map((source) => source.emailId),
      ),
    );
  const runOf = new Map(rows.map((row) => [row.id, row.runId]));
  const held = new Set(runOf.values());
  return uniq([
    ...sources.flatMap((source) => {
      const runs = launched.get(source.ledgerPartyId) ?? [];
      const own = runs.filter((id) => id === runOf.get(source.emailId));
      return own.length ? own : runs.filter((id) => !held.has(id));
    }),
    ...[...launched.values()].flat(),
  ]);
}

/**
 * A member's explicit authorization to import selected Emails, their own or
 * another household member's (ADR 0044). Every Email must belong to a member
 * with a login, be unchanged since review, not unrelated (another member's must
 * be related), and hold retained content; one refusal launches nothing. Each
 * owner's Emails reach the shared launcher once, as that owner: the Run reads
 * their mailbox. Overlapping source sets return every owning Run a member
 * started; an Email an automatic Run holds is refused by that Run's name.
 */
export async function startEmailImport(
  db: Database,
  rawInput: EmailImportInput,
  actor: ActorContext,
  ports: ImportPorts = {},
) {
  const input = emailImportInput.parse(rawInput);
  assertDirectMember(actor);
  const caller = await currentMemberLedgerParty(db, actor);
  if (!caller) throw callerIsNotMember();
  const ids = input.items.map((item) => item.id);
  if (new Set(ids).size !== ids.length)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "An Email was selected more than once.",
    );
  const reviewed = await readImportSources(db, input.items, actor);
  if (!reviewed.length)
    throw createAppError("MAIL_REQUEST_REFUSED", "Select at least one Email.");
  const launch = ports.launch ?? startMailImport;
  // One transaction: a refusal for one owner's Emails starts no other owner's Run.
  const runIds = await withTransactionDatabase(db, async (tx) => {
    await lockImportSources(tx, reviewed, actor, caller);
    // An Email can be reclassified, changed or removed until its lock is held.
    const sources = await readImportSources(tx, input.items, actor);
    const byOwner = groupBy(sources, (source) => source.ledgerPartyId);
    const launched = new Map<string, RunId[]>();
    for (const [ledgerPartyId, owned] of Object.entries(byOwner).sort(
      ([left], [right]) => left.localeCompare(right),
    )) {
      const [head] = owned;
      if (!head) continue;
      const started = await launch(tx, {
        ledgerPartyId: head.ledgerPartyId,
        userId: head.ownerUserId,
        messageIds: owned.map((source) => source.orderMailId),
        expectedChecksums: owned.map(({ orderMailId, checksum }) => ({
          orderMailId,
          checksum,
        })),
      });
      launched.set(
        ledgerPartyId,
        started.map((item) => runEntityId.parse(item.runId)),
      );
    }
    // Launch order is a lock order; the caller sees its own selection order.
    return runsInSelectionOrder(tx, sources, launched);
  });
  const runs = runIds.length
    ? await getDb(db)
        .select({ id: run.id, shortcode: run.shortcode })
        .from(run)
        .where(inArray(run.id, runIds))
    : [];
  return emailImportOut.parse({
    runIds: runIds.map((id) => {
      const code = runs.find((row) => row.id === id)?.shortcode;
      if (!code) throw new Error("Email import Run was not persisted.");
      return code;
    }),
  });
}
