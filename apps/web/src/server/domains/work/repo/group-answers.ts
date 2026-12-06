import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { GroupAnswer } from "@cubby/schemas/kernel/stage";
import {
  STATEMENT_SELLER_UNKNOWN,
  statementMerchantKey,
  statementSellerKey,
  statementSellerSubject,
} from "@cubby/schemas/statement-answers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialAccount,
  financialTransaction,
  ledgerParty,
  sourceOccurrence,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import { cashPurchaserSubject } from "~/server/domains/financial-account/policy/purchaser";
import { updateFinancialAccount } from "~/server/domains/financial-account/repo/financial-account";
import {
  canonicalDescriptor,
  descriptionAlias,
  descriptorLast4,
  externalAlias,
} from "~/server/domains/financial-transaction/policy/statement-account";
import {
  accountAliases,
  vendorMerchants,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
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

const refused = (message: string) =>
  createAppError("MACHINERY_DECISION_NOT_OFFERED", message);

const answerUuid = (value: string) => {
  const parsed = z.uuid().safeParse(value);
  if (!parsed.success) throw stale();
  return parsed.data;
};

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
        sql`${sourceOccurrence.id} = ${answerUuid(occurrenceId)}::uuid`,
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
  if (owners.some((row) => row.id !== target.id))
    throw refused(
      "Another financial account already claims this source account. Pick this record individually or update that account's source aliases.",
    );
  if (
    target.sourceAliases.some(
      (alias) =>
        alias.source === head.source &&
        (id
          ? alias.externalAccountId === id
          : canonicalDescriptor(alias.alias) ===
            canonicalDescriptor(head.descriptor)),
    )
  ) {
    const { indexKey, raiseKeys } = await import("~/server/kernel/api");
    await raiseKeys(
      db,
      [indexKey(accountAliases.name, key)],
      "standing-account-alias",
    );
    return;
  }
  if (!id) {
    const normalized = canonicalDescriptor(head.descriptor);
    if (!normalized)
      throw refused(
        "This source record has no account descriptor to save as a standing alias. Pick this record individually.",
      );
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
    if (providerIds.size > 1)
      throw refused(
        "This source descriptor maps to multiple provider accounts. Pick this record individually instead of saving a standing alias.",
      );
    if (
      observed.rows.some(
        (row) => row.account !== null && row.account !== target.id,
      )
    )
      throw refused(
        "Another record with this source descriptor is already booked to a different financial account. Pick this record individually or move that record first.",
      );
    if (
      lastFour &&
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
      throw refused(
        `Another financial account holds a card ending in ${lastFour} for this date. Pick this record individually instead of saving a standing alias.`,
      );
  }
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
  const { indexKey, raiseKeys } = await import("~/server/kernel/api");
  await raiseKeys(
    db,
    [indexKey(accountAliases.name, key)],
    "standing-account-alias",
  );
}

/** Both standing answers apply to a charge still seeking its first booking. */
const hasNoAcceptedSpending = sql`
  NOT EXISTS (SELECT FROM "FinancialTransactionAllocation" a
    WHERE a."transactionId" = ${financialTransaction.id} AND ${notDeleted("a")})
  AND NOT EXISTS (SELECT FROM "RecordKey" k
    WHERE k."scopeKind" = 'purchaseEvent' AND k."scopeKey" = ${financialTransaction.id}::text
      AND k.entity IN (${entitySchema.enum.purchase}, ${entitySchema.enum.expense}) AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL)`;

async function answerVendor(
  db: Database,
  actor: ActorContext,
  transactionId: string,
  answer: GroupAnswer,
  candidates?: readonly string[],
) {
  const q = getDb(db);
  const [transaction] = await q
    .select({
      id: financialTransaction.id,
      rawDescription: financialTransaction.rawDescription,
      merchant: financialTransaction.merchant,
    })
    .from(financialTransaction)
    .where(
      and(
        sql`${financialTransaction.id} = ${answerUuid(transactionId)}::uuid`,
        notDeleted(financialTransaction),
        hasNoAcceptedSpending,
      ),
    )
    .limit(1);
  if (!transaction) throw stale();
  const key = statementSellerKey(
    transaction.rawDescription ?? transaction.merchant,
  );
  if (
    !key ||
    groupAnswerFor(
      "vendor",
      key,
      answer.choice,
      transaction.id,
      transaction.rawDescription,
      transaction.merchant,
    ).revision !== answer.revision
  )
    throw stale();
  const noVendor = answer.choice === STATEMENT_SELLER_UNKNOWN;
  const choices = (noVendor ? [] : (candidates ?? [answer.choice])).map(
    (candidate) => parseShortcodeFor("vendor", candidate),
  );
  const targets = await q
    .select()
    .from(vendor)
    .where(
      and(
        inArray(vendor.shortcode, choices),
        isNull(vendor.systemKey),
        notDeleted(vendor),
      ),
    );
  if (targets.length !== choices.length) throw stale();
  const owners = await vendorIdentityMatches(db, {
    names: [key],
    website: null,
  });
  if (targets.length !== 1) {
    if (owners.length) throw stale();
    const { decide } = await import("~/server/kernel/api");
    await decide(db, actor, [
      {
        channel: "assignment",
        subject: statementSellerSubject(answer.groupKey),
        field: "candidates",
        kind: "set",
        value: noVendor ? STATEMENT_SELLER_UNKNOWN : choices,
      },
    ]);
    return;
  }
  const [target] = targets;
  if (!target) throw stale();
  if (owners.some((row) => row.id !== target.id))
    throw refused(
      "Another vendor already claims this merchant name. Pick this record individually or update that vendor's aliases.",
    );
  if (target.aliases.some((alias) => statementMerchantKey(alias) === key)) {
    const { indexKey, raiseKeys } = await import("~/server/kernel/api");
    await raiseKeys(
      db,
      [indexKey(vendorMerchants.name, key)],
      "standing-vendor-alias",
    );
    return;
  }
  await updateVendor(
    db,
    parseShortcodeFor("vendor", target.shortcode),
    { aliases: [...target.aliases, key] },
    actor,
  );
  const { indexKey, raiseKeys } = await import("~/server/kernel/api");
  await raiseKeys(
    db,
    [indexKey(vendorMerchants.name, key)],
    "standing-vendor-alias",
  );
}

async function answerCashPurchaser(
  db: Database,
  actor: ActorContext,
  transactionId: string,
  answer: GroupAnswer,
) {
  if (actor.runId || actor.agentId?.startsWith("pi:")) throw stale();
  const q = getDb(db);
  const [account] = await q
    .select({ id: financialAccount.id })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialTransaction.accountId, financialAccount.id),
    )
    .innerJoin(ledgerParty, eq(financialAccount.ledgerPartyId, ledgerParty.id))
    .where(
      and(
        sql`${financialTransaction.id} = ${answerUuid(transactionId)}::uuid`,
        notDeleted(financialTransaction),
        notDeleted(financialAccount),
        notDeleted(ledgerParty),
        sql`${financialAccount.identity}->>'kind' = ${"cash"} AND ${ledgerParty.kind} = ${"household"}`,
        hasNoAcceptedSpending,
      ),
    )
    .limit(1);
  const choice = parseShortcodeFor("ledgerParty", answer.choice);
  if (
    !account ||
    groupAnswerFor(
      "financialAccount",
      cashPurchaserSubject(account.id),
      choice,
      transactionId,
    ).revision !== answer.revision
  )
    throw stale();
  const [purchaser] = await q
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.shortcode, choice),
        eq(ledgerParty.kind, "member"),
        sql`${ledgerParty.userId} IS NOT NULL`,
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  if (!purchaser) throw stale();
  const { decide } = await import("~/server/kernel/api");
  await decide(db, actor, [
    {
      channel: "assignment",
      subject: cashPurchaserSubject(account.id),
      field: "purchaserId",
      kind: "set",
      value: choice,
    },
  ]);
}

export async function writeStandingAnswer(
  db: Database,
  actor: ActorContext,
  subject: string,
  answer: GroupAnswer,
  candidates?: readonly string[],
) {
  if (answer.answerTarget === "financialAccount" && subject.startsWith("bank:"))
    await answerAccount(db, actor, subject.slice("bank:".length), answer);
  else if (
    answer.answerTarget === "financialAccount" &&
    subject.startsWith("purchaseEvent:")
  )
    await answerCashPurchaser(
      db,
      actor,
      subject.slice("purchaseEvent:".length),
      answer,
    );
  else if (
    answer.answerTarget === "vendor" &&
    subject.startsWith("purchaseEvent:")
  )
    await answerVendor(
      db,
      actor,
      subject.slice("purchaseEvent:".length),
      answer,
      candidates,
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
