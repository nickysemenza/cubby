/**
 * The persistence side of the mail financial event port. A preparation is an
 * in-process value minted only after declared inference on one exact original;
 * a parsed payload never carries authority. Booking revalidates it against the
 * current retained original inside the writer's transaction.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type { FinancialMailEvent } from "@cubby/schemas/financial-mail-event";
import type { EmailId } from "@cubby/schemas/identifiers";
import { normalizeEvidenceText } from "@cubby/shared/evidence-text";
import { and, eq, inArray } from "drizzle-orm";
import { escapeRegExp } from "es-toolkit";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  type RepositoryQueryTransaction as DrizzleTransaction,
  repositoryQueries as unwrapDb,
} from "~/server/db/repository-access.boundary";
import {
  email as emailTable,
  ledgerParty,
  orderMail,
} from "~/server/db/retained-tables";
import {
  hydrateRetainedMailRow,
  retainedMailJoin,
  retainedMailRowProjection,
  type RetainedMail,
} from "~/server/domains/mail/repo/retained-mail";
import { createAppError } from "~/server/errors/app-error";
import { htmlWasm } from "~/server/wasm-html";

export type PreparedMailFinancialEvent = Readonly<{
  event: FinancialMailEvent;
  paymentNotice: boolean;
  emailId: EmailId;
  checksum: string;
  /** Every model-copied value the event rests on, verbatim. */
  literals: readonly string[];
}>;

const genuine = new WeakSet<PreparedMailFinancialEvent>();

/** Called only by the service after verified inference in this invocation. */
export function mintPreparedMailFinancialEvent(
  value: PreparedMailFinancialEvent,
): PreparedMailFinancialEvent {
  const prepared = Object.freeze({
    ...value,
    event: Object.freeze({
      ...value.event,
      amount: Object.freeze({ ...value.event.amount }),
    }),
    literals: Object.freeze([...value.literals]),
  });
  genuine.add(prepared);
  return prepared;
}

/** Verify the same copied source spans before and inside the writer. */
export function missingMailFinancialLiteral(
  mail: Pick<RetainedMail, "subject" | "content">,
  literals: readonly string[],
  paymentNotice: boolean,
  sourceAccountLabel: string | null = null,
) {
  const { content } = mail;
  const html = content.bodyHtml
    ? htmlWasm.compact_email_html(content.bodyHtml)
    : null;
  const text = [
    paymentNotice ? mail.subject : null,
    content.bodyText,
    html?.text,
  ]
    .filter(Boolean)
    .join("\n");
  const corpus = normalizeEvidenceText(text);
  const present = (haystack: string, needle: string) => {
    if (!needle || !haystack.includes(needle)) return false;
    if (!paymentNotice) return true;
    // A partial amount or account number is not a copied payment fact.
    const prefix = /^\d/u.test(needle) ? "(?<!\\d[.,]?)" : "";
    const suffix = /\d$/u.test(needle) ? "(?![.,]?\\d)" : "";
    return new RegExp(prefix + escapeRegExp(needle) + suffix, "u").test(
      haystack,
    );
  };
  const missing = literals.find(
    (literal) => !present(corpus, normalizeEvidenceText(literal)),
  );
  if (missing !== undefined || sourceAccountLabel === null) return missing;
  const labelOptions = { ignoreBrandMarks: true };
  if (
    !present(
      normalizeEvidenceText(text, labelOptions),
      normalizeEvidenceText(sourceAccountLabel, labelOptions),
    )
  )
    return sourceAccountLabel;
}

/** The actor's own related, retained original for one Email, optionally locked. */
export async function readMailFinancialSource(
  db: Database | DrizzleTransaction,
  emailId: EmailId,
  actor: Pick<ActorContext, "userId">,
  lock?: "share",
) {
  const parties = unwrapDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    );
  const query = unwrapDb(db)
    .select({ mail: retainedMailRowProjection, message: emailTable })
    .from(emailTable)
    .innerJoin(orderMail, retainedMailJoin)
    .where(
      and(
        eq(emailTable.id, emailId),
        notDeleted(emailTable),
        inArray(emailTable.ledgerPartyId, parties),
      ),
    )
    .limit(1);
  const [row] = await (lock ? query.for(lock, { of: emailTable }) : query);
  if (
    !row ||
    row.message.classification !== "related" ||
    row.message.contentClearedAt ||
    ["excluded", "deleted"].includes(row.message.status) ||
    row.message.checksum !== row.mail.rawChecksum
  )
    return null;
  return {
    message: row.message,
    mail: await hydrateRetainedMailRow(row.mail),
  };
}

/**
 * Inside the booking transaction: the preparation must be genuine and its
 * Email unchanged, still related and retained, with every literal still
 * present in the original. Returns the event to book from.
 */
export async function assertMailFinancialEvidenceCurrent(
  tx: Database | DrizzleTransaction,
  preparation: PreparedMailFinancialEvent,
  actor: Pick<ActorContext, "userId">,
): Promise<FinancialMailEvent> {
  if (!genuine.has(preparation))
    throw new Error(
      "Mail financial evidence must come from this invocation's verified preparation.",
    );
  const current = await readMailFinancialSource(
    tx,
    preparation.emailId,
    actor,
    "share",
  );
  if (!current || current.mail.rawChecksum !== preparation.checksum)
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "The Email changed or is no longer retained; prepare its financial evidence again.",
    );
  if (
    missingMailFinancialLiteral(
      current.mail,
      preparation.literals,
      preparation.paymentNotice,
      preparation.paymentNotice ? preparation.event.sourceAccountLabel : null,
    ) !== undefined
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "The Email no longer shows the financial evidence its preparation read.",
    );
  return preparation.event;
}
