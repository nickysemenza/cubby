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
import {
  GROUP_ANSWER_FIELD,
  groupAnswer,
  type GroupAnswer,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
import { qualityOverviewData } from "@cubby/schemas/observability";
import {
  STATEMENT_SELLER_RESEARCH,
  STATEMENT_SELLER_UNKNOWN,
  statementMerchantKey,
  statementSellerKey,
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
  purchaserKey,
  standingPurchasers,
} from "~/server/domains/vendor-account/repo/purchaser-key";
import { updateVendorAccount } from "~/server/domains/vendor-account/repo/vendor-account";
import {
  updateVendor,
  vendorIdentityMatches,
} from "~/server/domains/vendor/repo/vendor";
import { createAppError } from "~/server/errors/app-error";
import { changed, decide, householdWrite } from "~/server/kernel/api";
import type { DecisionInput } from "~/server/kernel/declare";
import type { KernelChange, Key, ReadIndex } from "~/server/kernel/define";
import { groupAnswerFor, indexKey } from "~/server/kernel/keys";
import { dependentScopeCounts } from "~/server/kernel/work-state-read";

/** What identifies one standing fact, per kind. */
type Identities = {
  /** A source account, by provider account id or else its descriptor. */
  statementAccountAlias: {
    source: string;
    providerAccountId: string | null;
    descriptor: string;
  };
  /** A statement seller, by its bank description. */
  vendorMerchant: { description: string | null | undefined };
  /** One household cash account. */
  cashPurchaser: { accountId: string };
  /** One member's own mail from one proven seller. */
  mailPurchaser: { partyId: string; vendorId: string };
};

/** The evidence an offered answer was computed from, per kind. */
type Evidence = {
  statementAccountAlias: { observationId: string };
  vendorMerchant: {
    transactionId: string;
    rawDescription: string | null;
    merchant: string | null;
  };
  cashPurchaser: { transactionId: string };
  mailPurchaser: { questionId: string };
};

export type StandingFactKind = keyof Identities;

type Declaration<K extends StandingFactKind> = {
  /** The record a Group answer of this kind chooses. */
  answerTarget: GroupAnswer["answerTarget"];
  /** The scope kind whose subject offers this kind's answer. */
  scope: string;
  /** The read index a standing input of this kind cites, if it has one. */
  index(): ReadIndex | null;
  key(identity: Identities[K]): string | null;
  evidence(evidence: Evidence[K]): readonly (string | null)[];
  /** Validate one answer against current evidence and save it. */
  record(
    ports: StandingFactPorts,
    tx: Database,
    actor: ActorContext,
    id: string,
    answer: GroupAnswer,
    value: unknown,
  ): Promise<Saved>;
};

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

async function productionPorts(): Promise<StandingFactPorts> {
  const [purchaserEvidence, mailAccount] = await Promise.all([
    import("~/server/domains/purchase-import/repo/purchaser-evidence"),
    import("~/server/domains/purchase-import/repo/gmail/mail-account"),
  ]);
  return {
    householdWrite,
    changed,
    decide: (tx, actor, decisions) => decide(tx, actor, decisions),
    updateFinancialAccount,
    updateVendor,
    vendorIdentityMatches,
    updateVendorAccount,
    readStandingPurchaserBasis: purchaserEvidence.readStandingPurchaserBasis,
    ensureMailVendorAccount: mailAccount.ensureMailVendorAccount,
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

const declarations: { [K in StandingFactKind]: Declaration<K> } = {
  statementAccountAlias: {
    answerTarget: "financialAccount",
    scope: "bank",
    index: () => accountAliases,
    key: ({ source, providerAccountId, descriptor }) =>
      providerAccountId
        ? externalAlias(source, providerAccountId)
        : descriptor.trim()
          ? descriptionAlias(source, descriptor)
          : null,
    evidence: ({ observationId }) => [observationId],
    record: recordAccountAlias,
  },
  vendorMerchant: {
    answerTarget: "vendor",
    scope: "purchaseEvent",
    index: () => vendorMerchants,
    key: ({ description }) => statementSellerKey(description),
    evidence: ({ transactionId, rawDescription, merchant }) => [
      transactionId,
      rawDescription,
      merchant,
    ],
    record: recordVendorMerchant,
  },
  cashPurchaser: {
    answerTarget: "financialAccount",
    scope: "purchaseEvent",
    index: () => null,
    key: ({ accountId }) => cashPurchaserSubject(accountId),
    evidence: ({ transactionId }) => [transactionId],
    record: recordCashPurchaser,
  },
  mailPurchaser: {
    answerTarget: "vendorAccount",
    scope: "email",
    index: () => standingPurchasers,
    key: ({ partyId, vendorId }) => purchaserKey(partyId, vendorId),
    evidence: ({ questionId }) => [questionId],
    record: recordMailPurchaser,
  },
};

// SAFETY: `declarations` is a mapped object over exactly the StandingFactKind keys.
const kinds = Object.keys(declarations) as StandingFactKind[];

/** Statement identities can lack a key; account and purchaser identities always have one. */
type KeyOf<K extends StandingFactKind> = K extends
  | "statementAccountAlias"
  | "vendorMerchant"
  ? string | null
  : string;

/** The retained identity key one standing fact is saved under, or null when the record has none. */
export function standingFactKey<K extends StandingFactKind>(
  kind: K,
  identity: Identities[K],
): KeyOf<K> {
  // SAFETY: only the statement kinds' key functions return null.
  return declarations[kind].key(identity) as KeyOf<K>;
}

/** The read index holding one kind's standing facts. */
function standingFactIndex(
  kind: "statementAccountAlias" | "vendorMerchant" | "mailPurchaser",
): ReadIndex {
  return declarations[kind].index()!;
}

/** The index key a standing input cites as its provenance. */
export function standingFactRef(
  kind: "statementAccountAlias" | "vendorMerchant" | "mailPurchaser",
  key: string,
): Key {
  return indexKey(standingFactIndex(kind).name, key);
}

/**
 * The Decision subject a kind kept as a Decision is stored under: the cash
 * account's purchaser, or the researched Vendor candidates of one seller.
 */
export function standingFactSubject(
  kind: "vendorMerchant" | "cashPurchaser",
  key: string,
): string {
  return kind === "cashPurchaser"
    ? key
    : statementSellerSubject(
        groupAnswerFor("vendor", key, STATEMENT_SELLER_RESEARCH).groupKey,
      );
}

const answerFor = <K extends StandingFactKind>(
  kind: K,
  key: string,
  choice: string,
  evidence: Evidence[K],
): GroupAnswer =>
  groupAnswerFor(
    declarations[kind].answerTarget,
    key,
    choice,
    ...declarations[kind].evidence(evidence),
  );

/** The Group answer action that saves `choice` for every record sharing `key`. */
export function offerStandingFact<K extends StandingFactKind>(
  kind: K,
  key: string,
  choice: string,
  evidence: Evidence[K],
  action: { subject: string; label: string },
): KernelGapAction {
  return {
    channel: "assignment",
    kind: "set",
    subject: action.subject,
    field: GROUP_ANSWER_FIELD,
    value: answerFor(kind, key, choice, evidence),
    label: action.label,
  };
}

/** Whether a question offers a Group answer among its actions. */
export const offersStandingFact = (
  actions: readonly Pick<KernelGapAction, "field">[],
) => actions.some(({ field }) => field === GROUP_ANSWER_FIELD);

/** Whether one decision answers a Group answer rather than its own record. */
export const isStandingFactAnswer = (decision: { field?: string | null }) =>
  decision.field === GROUP_ANSWER_FIELD;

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
  const kind = kinds.find(
    (candidate) =>
      declarations[candidate].scope === scope &&
      declarations[candidate].answerTarget === answer.answerTarget,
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
  const declaration = declarations[kind];
  const ports = options.ports ?? (await productionPorts());
  return ports.householdWrite(db, async (tx) => {
    await options.guard?.(tx);
    const saved = await declaration.record(
      ports,
      tx,
      actor,
      id,
      answer,
      input.value,
    );
    const index = declaration.index();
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
    answerFor("statementAccountAlias", key, choice, { observationId: head.id })
      .revision !== answer.revision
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
    answerFor("vendorMerchant", key, answer.choice, {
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
    answerFor("cashPurchaser", key, choice, { transactionId }).revision !==
      answer.revision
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
    answerFor("mailPurchaser", key, basis.partyShortcode, {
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
  const indexes = kinds.flatMap((kind) => {
    const index = declarations[kind].index();
    return index ? [index] : [];
  });
  const counts = await dependentScopeCounts(db, {
    factKinds: indexes.map((index) => `index:${getTableName(index.table)}`),
    keyPrefixes: indexes.map((index) => `index:${index.name}:`),
    limit: 15,
  });
  return counts.map((row) => impactRow.parse(row));
}
