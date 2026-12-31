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
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { decideEmailPurchase } from "~/domains/email/server/repo/email-purchase-decision";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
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

/**
 * A member's explicit authorization to import selected Emails, their own or
 * another household member's (ADR 0044). Every Email must belong to a member
 * with a login, be unchanged since review, not unrelated, and hold retained
 * content; one refusal launches nothing. Each owner's Emails reach the shared
 * launcher once, as that owner: the Run reads their mailbox. Overlapping source
 * sets return every owning Run a member started; an Email an automatic Run
 * holds is refused by that Run's name.
 */
export async function startEmailImport(
  db: Database,
  rawInput: EmailImportInput,
  actor: ActorContext,
  ports: ImportPorts = {},
) {
  const input = emailImportInput.parse(rawInput);
  assertDirectMember(actor);
  if (!(await currentMemberLedgerParty(db, actor)))
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Importing an Email requires a household member.",
    );
  const ids = input.items.map((item) => item.id);
  if (new Set(ids).size !== ids.length)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "An Email was selected more than once.",
    );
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
          ids.map((id) => parseShortcodeFor("email", id)),
        ),
        notDeleted(emailTable),
      ),
    );
  const sources: {
    ledgerPartyId: LedgerPartyId;
    ownerUserId: string;
    orderMailId: string;
    checksum: string;
  }[] = [];
  for (const item of input.items) {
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
    if (
      email.classification === "unrelated" ||
      ["deleted", "excluded"].includes(email.status)
    )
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
      ledgerPartyId: email.ledgerPartyId,
      ownerUserId: row.ownerUserId,
      orderMailId: email.orderMailId,
      checksum: item.expectedChecksum,
    });
  }
  if (!sources.length)
    throw createAppError("MAIL_REQUEST_REFUSED", "Select at least one Email.");
  const launch = ports.launch ?? startMailImport;
  // One transaction: a refusal for one owner's Emails starts no other owner's Run.
  const admitted = await withTransactionDatabase(db, async (tx) => {
    const started: Awaited<ReturnType<typeof startMailImport>> = [];
    for (const owned of Object.values(
      groupBy(sources, (source) => source.ledgerPartyId),
    )) {
      const [head] = owned;
      if (!head) continue;
      started.push(
        ...(await launch(tx, {
          ledgerPartyId: head.ledgerPartyId,
          userId: head.ownerUserId,
          messageIds: owned.map((source) => source.orderMailId),
          expectedChecksums: owned.map(({ orderMailId, checksum }) => ({
            orderMailId,
            checksum,
          })),
        })),
      );
    }
    return started;
  });
  const runs = admitted.length
    ? await getDb(db)
        .select({ id: run.id, shortcode: run.shortcode })
        .from(run)
        .where(
          inArray(
            run.id,
            admitted.map((item) => runEntityId.parse(item.runId)),
          ),
        )
    : [];
  return emailImportOut.parse({
    runIds: admitted.map((item) => {
      const code = runs.find((row) => row.id === item.runId)?.shortcode;
      if (!code) throw new Error("Email import Run was not persisted.");
      return code;
    }),
  });
}
