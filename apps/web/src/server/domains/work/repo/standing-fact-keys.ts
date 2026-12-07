import {
  GROUP_ANSWER_FIELD,
  type GroupAnswer,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
import {
  STATEMENT_SELLER_RESEARCH,
  statementSellerKey,
  statementSellerSubject,
} from "@cubby/schemas/statement-answers";

import { cashPurchaserSubject } from "~/server/domains/financial-account/policy/purchaser";
import {
  descriptionAlias,
  externalAlias,
} from "~/server/domains/financial-transaction/policy/statement-account";
import {
  accountAliases,
  vendorMerchants,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import {
  purchaserKey,
  standingPurchasers,
} from "~/server/domains/vendor-account/repo/purchaser-key";
import type { Key, ReadIndex } from "~/server/kernel/define";
import { groupAnswerFor, indexKey } from "~/server/kernel/keys";

/** What identifies one standing fact, per kind. */
export type StandingFactIdentities = {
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
export type StandingFactEvidence = {
  statementAccountAlias: { observationId: string };
  vendorMerchant: {
    transactionId: string;
    rawDescription: string | null;
    merchant: string | null;
  };
  cashPurchaser: { transactionId: string };
  mailPurchaser: { questionId: string };
};

export type StandingFactKind = keyof StandingFactIdentities;

type StandingFactSpec<K extends StandingFactKind> = {
  /** The record a Group answer of this kind chooses. */
  answerTarget: GroupAnswer["answerTarget"];
  /** The scope kind whose subject offers this kind's answer. */
  scope: string;
  /** The read index a standing input of this kind cites, if it has one. */
  index(): ReadIndex | null;
  key(identity: StandingFactIdentities[K]): string | null;
  evidence(evidence: StandingFactEvidence[K]): readonly (string | null)[];
};

export const standingFactSpecs: {
  [K in StandingFactKind]: StandingFactSpec<K>;
} = {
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
  },
  cashPurchaser: {
    answerTarget: "financialAccount",
    scope: "purchaseEvent",
    index: () => null,
    key: ({ accountId }) => cashPurchaserSubject(accountId),
    evidence: ({ transactionId }) => [transactionId],
  },
  mailPurchaser: {
    answerTarget: "vendorAccount",
    scope: "email",
    index: () => standingPurchasers,
    key: ({ partyId, vendorId }) => purchaserKey(partyId, vendorId),
    evidence: ({ questionId }) => [questionId],
  },
};

// SAFETY: `standingFactSpecs` is a mapped object over exactly the StandingFactKind keys.
export const standingFactKinds = Object.keys(
  standingFactSpecs,
) as StandingFactKind[];

/** Statement identities can lack a key; account and purchaser identities always have one. */
type KeyOf<K extends StandingFactKind> = K extends
  | "statementAccountAlias"
  | "vendorMerchant"
  ? string | null
  : string;

/** The retained identity key one standing fact is saved under, or null when the record has none. */
export function standingFactKey<K extends StandingFactKind>(
  kind: K,
  identity: StandingFactIdentities[K],
): KeyOf<K> {
  // SAFETY: only the statement kinds' key functions return null.
  return standingFactSpecs[kind].key(identity) as KeyOf<K>;
}

/** The read index holding one kind's standing facts. */
function standingFactIndex(
  kind: "statementAccountAlias" | "vendorMerchant" | "mailPurchaser",
): ReadIndex {
  return standingFactSpecs[kind].index()!;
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

export const standingFactAnswerFor = <K extends StandingFactKind>(
  kind: K,
  key: string,
  choice: string,
  evidence: StandingFactEvidence[K],
): GroupAnswer =>
  groupAnswerFor(
    standingFactSpecs[kind].answerTarget,
    key,
    choice,
    ...standingFactSpecs[kind].evidence(evidence),
  );

/** The Group answer action that saves `choice` for every record sharing `key`. */
export function offerStandingFact<K extends StandingFactKind>(
  kind: K,
  key: string,
  choice: string,
  evidence: StandingFactEvidence[K],
  action: { subject: string; label: string },
): KernelGapAction {
  return {
    channel: "assignment",
    kind: "set",
    subject: action.subject,
    field: GROUP_ANSWER_FIELD,
    value: standingFactAnswerFor(kind, key, choice, evidence),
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
