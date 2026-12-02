import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { GroupAnswer } from "@cubby/schemas/kernel/stage";
import {
  statementMerchantKey,
  statementSellerKey,
} from "@cubby/schemas/statement-answers";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialAccount,
  financialTransaction,
  sourceOccurrence,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import { updateFinancialAccount } from "~/server/domains/financial-account/repo/financial-account";
import {
  canonicalDescriptor,
  descriptionAlias,
  descriptorLast4,
  externalAlias,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import {
  updateVendor,
  vendorIdentityMatches,
} from "~/server/domains/vendor/repo/vendor";
import { createAppError } from "~/server/errors/app-error";
import { groupAnswerFor } from "~/server/kernel/keys";

const stale = () =>
  createAppError(
    "MACHINERY_DECISION_NOT_OFFERED",
    "The source identity or its answer changed. Refresh the question.",
  );

async function answerAccount(
  db: Database,
  actor: ActorContext,
  occurrenceId: string,
  answer: GroupAnswer,
) {
  const q = getDb(db);
  const [head] = await q
    .select({
      id: sourceTransactionRecord.id,
      source: sourceTransactionRecord.source,
      descriptor: sourceTransactionRecord.accountDescriptor,
      providerAccountId: sourceTransactionRecord.providerAccountId,
      providerData: sourceTransactionRecord.providerData,
      date: sourceTransactionRecord.statementDate,
    })
    .from(sourceOccurrence)
    .innerJoin(
      sourceTransactionRecord,
      eq(sourceTransactionRecord.id, sourceOccurrence.currentObservationId),
    )
    .where(
      and(
        sql`${sourceOccurrence.id}::text = ${occurrenceId}`,
        notDeleted(sourceOccurrence),
        notDeleted(sourceTransactionRecord),
        sql`${sourceOccurrence.reviewState} = ${"ready"} AND ${sourceOccurrence.disposition} <> ${"ignored"}
        AND ${sourceOccurrence.withdrawnAt} IS NULL AND ${sourceOccurrence.supersededByOccurrenceId} IS NULL`,
      ),
    )
    .limit(1);
  if (!head) throw stale();
  const id = statementProviderAccountId(
    head.source,
    head.providerAccountId,
    head.providerData,
  );
  const key = id
    ? externalAlias(head.source, id)
    : descriptionAlias(head.source, head.descriptor);
  const choice = parseShortcodeFor("financialAccount", answer.choice);
  if (
    groupAnswerFor("financialAccount", key, choice, head.id).revision !==
    answer.revision
  )
    throw stale();

  const accounts = await q
    .select()
    .from(financialAccount)
    .where(notDeleted(financialAccount));
  const target = accounts.find((row) => row.shortcode === choice);
  if (!target) throw stale();
  const owners = accounts.filter((row) =>
    row.sourceAliases.some(
      (alias) =>
        alias.source === head.source &&
        (id
          ? alias.externalAccountId === id
          : canonicalDescriptor(alias.alias) ===
            canonicalDescriptor(head.descriptor)),
    ),
  );
  if (owners.some((row) => row.id !== target.id)) throw stale();
  if (!id) {
    const normalized = canonicalDescriptor(head.descriptor);
    const lastFour = descriptorLast4(normalized);
    const observed = await q.execute<{
      provider: string | null;
      account: string | null;
    }>(sql`
      SELECT DISTINCT coalesce(r."providerAccountId",
        CASE WHEN r.source = ${"monarch"} THEN coalesce(r."providerData"->>'account_id', r."providerData"#>>'{account,id}', r."providerData"#>>'{transaction,account_id}') END
      ) AS provider, coalesce(t."accountId", o."accountId")::text AS account
      FROM "SourceTransactionRecord" r LEFT JOIN "SourceOccurrence" o ON o.id = r."occurrenceId" AND ${notDeleted("o")}
      LEFT JOIN "RecordKey" k ON k."scopeKind" = 'bankEvent' AND k."scopeKey" = o.id::text
        AND k.entity = ${"financialTransaction"} AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
      LEFT JOIN "FinancialTransaction" t ON t.id = coalesce(o."acceptedTransactionId", k."entityId") AND ${notDeleted("t")}
      WHERE r.source = ${head.source} AND ${notDeleted("r")}
        AND lower(btrim(regexp_replace(normalize(r."accountDescriptor", NFKC), '[[:space:]]+', ' ', 'g'))) = ${normalized}`);
    const providerIds = new Set(
      observed.rows.flatMap((row) => (row.provider ? [row.provider] : [])),
    );
    if (
      !normalized ||
      providerIds.size > 1 ||
      observed.rows.some(
        (row) => row.account !== null && row.account !== target.id,
      ) ||
      accounts.some(
        (row) =>
          row.id !== target.id &&
          row.cardNumbers.some(
            (card) =>
              card.last4 === lastFour &&
              (!card.validFrom || card.validFrom <= head.date) &&
              (!card.validTo || card.validTo >= head.date),
          ),
      )
    )
      throw stale();
  }
  if (
    target.sourceAliases.some(
      (alias) =>
        alias.source === head.source &&
        (id
          ? alias.externalAccountId === id
          : !alias.externalAccountId &&
            canonicalDescriptor(alias.alias) ===
              canonicalDescriptor(head.descriptor)),
    )
  )
    return;
  await updateFinancialAccount(
    db,
    choice,
    {
      sourceAliases: [
        ...target.sourceAliases,
        { source: head.source, alias: head.descriptor, externalAccountId: id },
      ],
    },
    actor,
  );
}

async function answerVendor(
  db: Database,
  actor: ActorContext,
  transactionId: string,
  answer: GroupAnswer,
) {
  const [transaction] = await getDb(db)
    .select({
      id: financialTransaction.id,
      rawDescription: financialTransaction.rawDescription,
      merchant: financialTransaction.merchant,
    })
    .from(financialTransaction)
    .where(
      and(
        sql`${financialTransaction.id}::text = ${transactionId}`,
        notDeleted(financialTransaction),
      ),
    )
    .limit(1);
  if (!transaction) throw stale();
  const key = statementSellerKey(
    transaction.rawDescription ?? transaction.merchant,
  );
  const choice = parseShortcodeFor("vendor", answer.choice);
  if (
    !key ||
    groupAnswerFor(
      "vendor",
      key,
      choice,
      transaction.id,
      transaction.rawDescription,
      transaction.merchant,
    ).revision !== answer.revision
  )
    throw stale();
  const [target] = await getDb(db)
    .select()
    .from(vendor)
    .where(and(eq(vendor.shortcode, choice), notDeleted(vendor)))
    .limit(1);
  if (!target) throw stale();
  const owners = await vendorIdentityMatches(db, {
    names: [key],
    website: null,
  });
  if (owners.some((row) => row.id !== target.id)) throw stale();
  if (target.aliases.some((alias) => statementMerchantKey(alias) === key))
    return;
  await updateVendor(db, choice, { aliases: [...target.aliases, key] }, actor);
}

export async function writeStandingAnswer(
  db: Database,
  actor: ActorContext,
  subject: string,
  answer: GroupAnswer,
) {
  if (answer.answerTarget === "financialAccount" && subject.startsWith("bank:"))
    await answerAccount(db, actor, subject.slice("bank:".length), answer);
  else if (
    answer.answerTarget === "vendor" &&
    subject.startsWith("purchaseEvent:")
  )
    await answerVendor(
      db,
      actor,
      subject.slice("purchaseEvent:".length),
      answer,
    );
  else if (
    answer.answerTarget === "vendorAccount" &&
    subject.startsWith("email:")
  ) {
    const { answerStandingPurchaser } =
      await import("~/server/domains/purchase-import/repo/purchaser-evidence");
    await answerStandingPurchaser(db, actor, subject, answer);
  } else throw stale();
}
