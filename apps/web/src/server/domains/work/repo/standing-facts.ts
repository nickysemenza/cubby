/**
 * Standing facts (GLOSSARY): an alias or purchaser assertion stored on the
 * record it identifies, saved for every record that shares one retained
 * identity key by a Group answer in Needs you.
 *
 * This module owns each kind end to end, so reconcilers, the machinery
 * decide path and observability ask it instead of spelling a kind's parts:
 *
 * - its identity key (`standingFactKey`) and the read index whose key a
 *   standing input cites as provenance (`standingFactRef`, `standingFactIndex`);
 * - the Group answer a reconciler offers (`offerStandingFact`) and the
 *   optimistic revision that answer carries;
 * - recording an answer (`recordStandingFact`): re-reading the current
 *   evidence, refusing a stale or conflicting answer, then in one household
 *   write saving the fact on its target record (or as its Decision), raising
 *   the kind's index key so every dependent scope wakes;
 * - the standing impact read (`readStandingFactImpact`).
 */
import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import {
  type LedgerPartyId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { groupAnswer, type GroupAnswer } from "@cubby/schemas/kernel/stage";
import { qualityOverviewData } from "@cubby/schemas/observability";
import {
  STATEMENT_SELLER_RESEARCH,
  STATEMENT_SELLER_UNKNOWN,
  statementMerchantKey,
  statementSellerResearch,
  statementSellerSubject,
} from "@cubby/schemas/statement-answers";
import { and, eq, getTableName, inArray, isNull, sql } from "drizzle-orm";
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
import { updateFinancialAccount } from "~/server/domains/financial-account/repo/financial-account";
import {
  canonicalDescriptor,
  descriptorLast4,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { ensureMailVendorAccount } from "~/server/domains/purchase-import/repo/gmail/mail-account";
import { readStandingPurchaserBasis } from "~/server/domains/purchase-import/repo/purchaser-evidence";
import { statementProviderAccountId } from "~/server/domains/transaction-import/policy/source-transaction-record-identity";
import { updateVendorAccount } from "~/server/domains/vendor-account/repo/vendor-account";
import {
  updateVendor,
  vendorIdentityMatches,
} from "~/server/domains/vendor/repo/vendor";
import { createAppError } from "~/server/errors/app-error";
import { changed, decide, householdWrite } from "~/server/kernel/api";
import type { DecisionInput } from "~/server/kernel/declare";
import type { KernelChange, Key } from "~/server/kernel/define";
import { indexKey } from "~/server/kernel/keys";
import { dependentScopeCounts } from "~/server/kernel/work-state-read";

import {
  standingFactAnswerFor,
  standingFactKey,
  standingFactKinds,
  standingFactSpecs,
  standingFactSubject,
  type StandingFactKind,
} from "./standing-fact-keys";

export {
  isStandingFactAnswer,
  offerStandingFact,
  standingFactKey,
  standingFactRef,
  standingFactSubject,
} from "./standing-fact-keys";

type Recorder = (
  ports: StandingFactPorts,
  tx: Database,
  actor: ActorContext,
  id: string,
  answer: GroupAnswer,
  value: unknown,
) => Promise<Saved>;

/**
 * The kernel effects and record writers recording reaches for. Production
 * passes the real ones; a test passes its own to watch what was written.
 */
type Writer<F extends (...args: never[]) => unknown> = (
  ...args: Parameters<F>
) => Promise<unknown>;

export type StandingFactPorts = {
  householdWrite: <T>(
    db: Database,
    work: (tx: Database) => Promise<T>,
  ) => Promise<T>;
  changed: (tx: Database, change: KernelChange) => Promise<number>;
  decide: (
    tx: Database,
    actor: ActorContext,
    decisions: readonly DecisionInput[],
  ) => Promise<unknown>;
  updateFinancialAccount: Writer<typeof updateFinancialAccount>;
  updateVendor: Writer<typeof updateVendor>;
  vendorIdentityMatches: (
    ...args: Parameters<typeof vendorIdentityMatches>
  ) => Promise<readonly { id: string }[]>;
  updateVendorAccount: Writer<typeof updateVendorAccount>;
  readStandingPurchaserBasis: (
    tx: Database,
    emailId: string,
  ) => Promise<{
    partyId: LedgerPartyId;
    vendorId: VendorId;
    partyShortcode: string;
    questionId: string;
  } | null>;
  ensureMailVendorAccount: (
    tx: Database,
    input: { vendorId: VendorId; ledgerPartyId: LedgerPartyId },
  ) => Promise<{ shortcode: string; standingMailPurchaser: boolean }>;
};

function productionPorts(): StandingFactPorts {
  return {
    householdWrite,
    changed,
    decide: (tx, actor, decisions) => decide(tx, actor, decisions),
    updateFinancialAccount,
    updateVendor,
    vendorIdentityMatches,
    updateVendorAccount,
    readStandingPurchaserBasis,
    ensureMailVendorAccount,
  };
}

/** What one recorded answer saved: the key it stands for and how it was kept. */
type Saved = { key: string; kept: "record" | "decision" | "unchanged" };

export type StandingFactRecorded = Saved & {
  kind: StandingFactKind;
  /** Index keys raised so scopes that read the fact reconcile again. */
  raised: readonly Key[];
  /** Scopes the raise dirtied. */
  woke: number;
};

const recorders: Record<StandingFactKind, Recorder> = {
  statementAccountAlias: recordAccountAlias,
  vendorMerchant: recordVendorMerchant,
  cashPurchaser: recordCashPurchaser,
  mailPurchaser: recordMailPurchaser,
};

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

/** The declared kind an answer on `subject` addresses, and the scope key it names. */
function kindOf(subject: string, answer: GroupAnswer) {
  const split = subject.indexOf(":");
  const scope = split < 0 ? "" : subject.slice(0, split);
  const id = subject.slice(split + 1);
  const kind = standingFactKinds.find(
    (candidate) =>
      standingFactSpecs[candidate].scope === scope &&
      standingFactSpecs[candidate].answerTarget === answer.answerTarget,
  );
  if (!kind || !id) throw stale();
  return { kind, id };
}

/**
 * Record one member's Group answer on `subject`: re-read the evidence the
 * answer was offered from, refuse it when that evidence or another record's
 * claim changed, then in one household write save the fact, raise its index
 * key and record its Decision. `guard` runs first inside that write, so a
 * caller's own freshness check commits or rolls back with the fact.
 */
export async function recordStandingFact(
  db: Database,
  actor: ActorContext,
  input: { subject: string; value?: unknown },
  options: {
    guard?: (tx: Database) => Promise<void>;
    ports?: StandingFactPorts;
  } = {},
): Promise<StandingFactRecorded> {
  const answer = groupAnswer.parse(input.value);
  const { kind, id } = kindOf(input.subject, answer);
  const spec = standingFactSpecs[kind];
  const record = recorders[kind];
  const ports = options.ports ?? productionPorts();
  return ports.householdWrite(db, async (tx) => {
    await options.guard?.(tx);
    const saved = await record(ports, tx, actor, id, answer, input.value);
    const index = spec.index();
    const raised =
      index && saved.kept !== "decision"
        ? [indexKey(index.name, saved.key)]
        : [];
    const woke =
      index && raised.length
        ? await ports.changed(tx, {
            index,
            values: [saved.key],
            reason: `standing-fact:${kind}`,
          })
        : 0;
    return { ...saved, kind, raised, woke };
  });
}

async function recordAccountAlias(
  ports: StandingFactPorts,
  db: Database,
  actor: ActorContext,
  occurrenceId: string,
  answer: GroupAnswer,
): Promise<Saved> {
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
  const key = standingFactKey("statementAccountAlias", {
    source: head.source,
    providerAccountId: id,
    descriptor: head.descriptor,
  });
  const choice = parseShortcodeFor("financialAccount", answer.choice);
  if (
    !key ||
    standingFactAnswerFor("statementAccountAlias", key, choice, {
      observationId: head.id,
    }).revision !== answer.revision
  )
    throw stale();

  const accounts = await q
    .select()
    .from(financialAccount)
    .where(notDeleted(financialAccount));
  const target = accounts.find((row) => row.shortcode === choice);
  if (!target) throw stale();
  const claims = (row: (typeof accounts)[number]) =>
    row.sourceAliases.some(
      (alias) =>
        alias.source === head.source &&
        (id
          ? alias.externalAccountId === id
          : canonicalDescriptor(alias.alias) ===
            canonicalDescriptor(head.descriptor)),
    );
  if (accounts.some((row) => row.id !== target.id && claims(row)))
    throw refused(
      "Another financial account already claims this source account. Pick this record individually or update that account's source aliases.",
    );
  if (claims(target)) return { key, kept: "unchanged" };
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
  await ports.updateFinancialAccount(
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
  return { key, kept: "record" };
}

/** Both purchase-side standing answers apply to a charge still seeking its first booking. */
const hasNoAcceptedSpending = sql`
  NOT EXISTS (SELECT FROM "FinancialTransactionAllocation" a
    WHERE a."transactionId" = ${financialTransaction.id} AND ${notDeleted("a")})
  AND NOT EXISTS (SELECT FROM "RecordKey" k
    WHERE k."scopeKind" = 'purchaseEvent' AND k."scopeKey" = ${financialTransaction.id}::text
      AND k.entity IN (${entitySchema.enum.purchase}, ${entitySchema.enum.expense}) AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL)`;

async function recordVendorMerchant(
  ports: StandingFactPorts,
  db: Database,
  actor: ActorContext,
  transactionId: string,
  answer: GroupAnswer,
  value: unknown,
): Promise<Saved> {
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
  const key = standingFactKey("vendorMerchant", {
    description: transaction.rawDescription ?? transaction.merchant,
  });
  if (
    !key ||
    standingFactAnswerFor("vendorMerchant", key, answer.choice, {
      transactionId: transaction.id,
      rawDescription: transaction.rawDescription,
      merchant: transaction.merchant,
    }).revision !== answer.revision
  )
    throw stale();
  const research =
    answer.choice === STATEMENT_SELLER_RESEARCH
      ? statementSellerResearch.parse(value).candidates
      : undefined;
  const noVendor = answer.choice === STATEMENT_SELLER_UNKNOWN;
  const choices = (noVendor ? [] : (research ?? [answer.choice])).map(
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
  const owners = await ports.vendorIdentityMatches(db, {
    names: [key],
    website: null,
  });
  if (targets.length !== 1) {
    if (owners.length) throw stale();
    await ports.decide(db, actor, [
      {
        channel: "assignment",
        subject: statementSellerSubject(answer.groupKey),
        field: "candidates",
        kind: "set",
        value: noVendor ? STATEMENT_SELLER_UNKNOWN : choices,
      },
    ]);
    return { key, kept: "decision" };
  }
  const [target] = targets;
  if (!target) throw stale();
  if (owners.some((row) => row.id !== target.id))
    throw refused(
      "Another vendor already claims this merchant name. Pick this record individually or update that vendor's aliases.",
    );
  if (target.aliases.some((alias) => statementMerchantKey(alias) === key))
    return { key, kept: "unchanged" };
  await ports.updateVendor(
    db,
    parseShortcodeFor("vendor", target.shortcode),
    { aliases: [...target.aliases, key] },
    actor,
  );
  return { key, kept: "record" };
}

async function recordCashPurchaser(
  ports: StandingFactPorts,
  db: Database,
  actor: ActorContext,
  transactionId: string,
  answer: GroupAnswer,
): Promise<Saved> {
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
  const key = account
    ? standingFactKey("cashPurchaser", { accountId: account.id })
    : null;
  if (
    !key ||
    standingFactAnswerFor("cashPurchaser", key, choice, { transactionId })
      .revision !== answer.revision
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
  await ports.decide(db, actor, [
    {
      channel: "assignment",
      subject: standingFactSubject("cashPurchaser", key),
      field: "purchaserId",
      kind: "set",
      value: choice,
    },
  ]);
  return { key, kept: "decision" };
}

async function recordMailPurchaser(
  ports: StandingFactPorts,
  db: Database,
  actor: ActorContext,
  emailId: string,
  answer: GroupAnswer,
): Promise<Saved> {
  const basis = await ports.readStandingPurchaserBasis(db, emailId);
  const key =
    basis &&
    standingFactKey("mailPurchaser", {
      partyId: basis.partyId,
      vendorId: basis.vendorId,
    });
  if (
    !basis ||
    !key ||
    standingFactAnswerFor("mailPurchaser", key, basis.partyShortcode, {
      questionId: basis.questionId,
    }).revision !== answer.revision
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "The purchaser evidence changed. Refresh the question.",
    );
  const account = await ports.ensureMailVendorAccount(db, {
    vendorId: basis.vendorId,
    ledgerPartyId: basis.partyId,
  });
  if (account.standingMailPurchaser) return { key, kept: "unchanged" };
  await ports.updateVendorAccount(
    db,
    parseShortcodeFor("vendorAccount", account.shortcode),
    { standingMailPurchaser: true },
    actor,
  );
  return { key, kept: "record" };
}

const impactRow = qualityOverviewData.shape.standingAnswerImpact.element;

/**
 * The standing facts with the most dependent scopes: for each record holding
 * one, how many scopes currently read a key it stands for.
 */
export async function readStandingFactImpact(
  db: Database,
): Promise<z.output<typeof impactRow>[]> {
  const indexes = standingFactKinds.flatMap((kind) => {
    const index = standingFactSpecs[kind].index();
    return index ? [index] : [];
  });
  const counts = await dependentScopeCounts(db, {
    factKinds: indexes.map((index) => `index:${getTableName(index.table)}`),
    keyPrefixes: indexes.map((index) => `index:${index.name}:`),
    limit: 15,
  });
  return counts.map((row) => impactRow.parse(row));
}
