import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  RecordSourceTransactionRecordsInput,
  SourceTransactionRecordConflict,
} from "@cubby/schemas/source-transaction-record";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { z } from "zod";

import { isAuthorizationHold } from "~/domains/financial-transaction/server/policy/bank-status";
import {
  matchStatementAccount,
  type StatementAccountCandidate,
} from "~/domains/financial-transaction/server/policy/statement-account";
import {
  providerIdentityClaims,
  statementProviderAccountId,
} from "~/domains/transaction-import/server/policy/source-transaction-record-identity";
import { statementTransactionKind } from "~/domains/transaction-import/server/policy/statement-transaction-kind";
import type {
  sourceTransactionRecord,
  transactionImport,
  transactionImportRecord,
} from "~/server/db/retained-tables";
import { constraintViolation } from "~/server/errors/app-error";

const nonEmptyText = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

const optionalString = z.string().nullish().catch(undefined);

const rawDescriptionPayload = z.object({
  cleansed_description: optionalString,
  original_description: optionalString,
  originalStatement: optionalString,
  plaidName: optionalString,
  merchantName: optionalString,
  merchant: z
    .union([z.string(), z.object({ name: optionalString })])
    .nullish()
    .catch(undefined),
  transaction: z
    .object({
      id: optionalString,
      cleansed_description: optionalString,
      original_description: optionalString,
      originalStatement: optionalString,
      plaidName: optionalString,
      merchantName: optionalString,
    })
    .nullish()
    .catch(undefined),
});

type DescribedRow = {
  rawDescription: string | null | undefined;
  merchant?: string | null;
  providerData?: unknown;
};

/** The row's description, and whether only a merchant name could supply one. */
export function describeRow({
  rawDescription,
  merchant,
  providerData,
}: DescribedRow): { text: string; fromMerchant: boolean } {
  if (nonEmptyText(rawDescription))
    return { text: rawDescription!, fromMerchant: false };
  const parsed = rawDescriptionPayload.safeParse(providerData);
  const payload = parsed.success ? parsed.data : null;
  const nestedTx = payload?.transaction ?? null;
  const firstText = (candidates: readonly unknown[]) =>
    candidates.map(nonEmptyText).find((text) => text !== null);
  const described = firstText([
    payload?.cleansed_description,
    nestedTx?.cleansed_description,
    payload?.original_description,
    nestedTx?.original_description,
    payload?.originalStatement,
    nestedTx?.originalStatement,
    payload?.plaidName,
    nestedTx?.plaidName,
  ]);
  if (described) return { text: described, fromMerchant: false };
  const named = firstText([
    payload?.merchantName,
    nestedTx?.merchantName,
    typeof payload?.merchant === "string"
      ? payload.merchant
      : payload?.merchant?.name,
    merchant,
  ]);
  return named
    ? { text: named, fromMerchant: true }
    : { text: rawDescription ?? "", fromMerchant: false };
}

/**
 * Fall back to provider payload description fields or merchant when
 * `rawDescription` is null/blank so statement observations and derived bank
 * transactions preserve any description the provider supplied.
 */
export const resolveRawDescription = (row: DescribedRow): string =>
  describeRow(row).text;

/**
 * The description Monarch's own payload gives an ID-backed row, which outranks
 * the caller's copy of it. Null unless the payload is the very transaction the
 * row names, on an account that does not contradict it.
 */
export function monarchPayloadDescription(
  source: string,
  row: Pick<
    RecordSourceTransactionRecordsInput["rows"][number],
    "providerTransactionId" | "providerAccountId" | "providerData"
  >,
): string | null {
  const id = row.providerTransactionId;
  if (source !== "monarch" || !id) return null;
  const payload = rawDescriptionPayload.safeParse(row.providerData);
  if (!payload.success || payload.data.transaction?.id !== id) return null;
  const claims = providerIdentityClaims(row.providerData);
  const accounts = new Set(claims.accounts);
  if (row.providerAccountId) accounts.add(row.providerAccountId);
  if (
    claims.malformed ||
    accounts.size > 1 ||
    claims.providerIds.some((claimed) => claimed !== id)
  )
    return null;
  return nonEmptyText(payload.data.transaction.cleansed_description);
}

/**
 * Source intake is two steps: `planSourceIntake` turns the locked rows and the
 * request into this closed list of writes, and `applySourceIntake` executes it
 * and reads nothing else. Rows the database has not minted yet are named by
 * reference and resolved while the writes run.
 */
type Owner = typeof sourceTransactionRecord.$inferSelect;
type Observation = typeof sourceTransactionRecord.$inferSelect;
type Batch = typeof transactionImport.$inferSelect;
type Member = {
  membership: typeof transactionImportRecord.$inferSelect;
  observation: Observation;
  legacyAlias: string | null;
};
type Row = RecordSourceTransactionRecordsInput["rows"][number];

export type Identity = {
  kind: "provider" | "positioned";
  scope: string;
  providerId: string | null;
  position: number | null;
};

/** One version of a row's facts and the references derived from them. */
export type FrozenFacts = {
  row: Row;
  factFingerprint: string;
  requestFingerprint: string;
  externalId: string;
  legacyExternalId: string;
};

export type PreparedRow = FrozenFacts & {
  identity: Identity | null;
  key: string;
  /** Neither the caller nor the payload described the row; a merchant name stands in. */
  describedByMerchant: boolean;
  /**
   * The same row before intake took the payload's description. A collection
   * retained under those facts still replays exactly.
   */
  submitted: FrozenFacts[];
};

type IntakeAccountCandidate = Omit<StatementAccountCandidate, "id"> & {
  id: NonNullable<Owner["accountId"]>;
};

export type SourceIntakeLoaded = {
  source: string;
  existingBatch: Batch | undefined;
  observedAt: Date;
  members: Member[];
  byKey: Map<string, Owner>;
  locked: Owner[];
  retained: Observation[];
  /** Retained observations a member explicitly replaced within their event. */
  supersededIds: ReadonlySet<Observation["id"]>;
  accounts?: readonly IntakeAccountCandidate[];
};

/** A stored occurrence, or one this plan mints, named by its identity key. */
export type OwnerRef =
  | { id: Owner["id"]; shortcode: string }
  | { minted: string };
/** A stored observation, or one this plan mints for an owner and fact set. */
export type MintedObservationRef = {
  minted: { owner: OwnerRef; factFingerprint: string };
};
export type ObservationRef = { id: Observation["id"] } | MintedObservationRef;

type BatchValues = Omit<
  RecordSourceTransactionRecordsInput["import"],
  "observedAt" | "coverage"
> & {
  observedAt: Date;
  coverage: RecordSourceTransactionRecordsInput["import"]["coverage"] | null;
};
type AnchorValues = Pick<
  typeof sourceTransactionRecord.$inferInsert,
  | "accountId"
  | "identityKind"
  | "identityScope"
  | "providerIdentity"
  | "physicalPosition"
  | "identityProof"
  | "reviewState"
  | "version"
  | "lastObservedAt"
>;
type ObservationValues = Omit<
  typeof sourceTransactionRecord.$inferInsert,
  "shortcode" | "batchId" | "eventId"
>;

type MintedAnchor = {
  key: string;
  /** A positioned event is physically owned by the batch that carries it. */
  positionedInBatch: boolean;
  values: AnchorValues;
};
type MintedObservation = {
  owner: OwnerRef;
  anchor?: MintedAnchor;
  factFingerprint: string;
  values: ObservationValues;
  aliases: {
    externalId: string;
    legacyExternalId: string;
    scopeEvidence: { identityKind: Identity["kind"]; scope: string };
  };
};
type HeadChange = {
  owner: OwnerRef;
  head: ObservationRef | null;
  accountId: Owner["accountId"];
  reviewState: Owner["reviewState"];
  lastObservedAt: Date;
  version: number;
};
type PlannedMembership = {
  observation: ObservationRef;
  rowPosition: number | null;
  requestFingerprint: string;
};

type SourceIntakeWrite =
  | { kind: "ensure_source"; source: string }
  | { kind: "insert_batch"; values: BatchValues }
  | { kind: "insert_observations"; rows: MintedObservation[] }
  | { kind: "update_heads"; changes: HeadChange[] }
  | { kind: "upsert_memberships"; rows: PlannedMembership[] }
  | { kind: "audit_occurrences"; before: Owner[] }
  | { kind: "audit_new_observations" }
  | { kind: "complete_batch" }
  | { kind: "withdraw_occurrence"; owner: Owner; at: Date }
  | { kind: "record_change" }
  | {
      kind: "audit_batch";
      before: Batch | undefined;
      /** Observations that already belonged to the batch before this request. */
      priorMemberIds: Observation["id"][];
    }
  /** A violated precondition the request reaches only after the writes before it. */
  | { kind: "refuse"; message: string };

type SourceIntakeReceipt = {
  batchId: Batch["id"] | null;
  batchCreated: boolean;
  dryRun: boolean;
  inserted: number;
  unchanged: number;
  alreadyInThisBatch: number;
  alreadyInAnotherBatch: number;
  rowCountStored: number;
  completed: boolean;
  revised: number;
  refreshed: number;
  withdrawn: number;
  occurrenceCodes: string[];
  signWarning: string | null;
  conflicts: SourceTransactionRecordConflict[];
};

/** A conflict whose event or observation may not be minted yet. */
type PlannedConflict = Omit<
  SourceTransactionRecordConflict,
  "eventId" | "observationId"
> & {
  event: OwnerRef;
  observation: { shortcode: string } | MintedObservationRef | null;
};

export type SourceIntakePlan = {
  writes: SourceIntakeWrite[];
  /** What a dry run reports; apply starts from it. */
  receipt: SourceIntakeReceipt;
  /** What a run that reaches the end of `writes` adds to the receipt. */
  outcome: {
    batchCreated: boolean;
    rowCountStored: number;
    completed: boolean;
    withdrawn: number;
    chosenOwners: OwnerRef[];
    withdrawalCodes: string[];
    conflicts: PlannedConflict[];
  };
};

type ChosenRow = {
  incoming: PreparedRow;
  owner: Owner | undefined;
  observation: Observation | undefined;
  member: Member | undefined;
};

/** A collection retained before intake took the payload's description replays under its own facts. */
function retainedSubmission(row: PreparedRow, members: Member[]): PreparedRow {
  const retains = (facts: FrozenFacts) =>
    members.some(
      ({ observation, membership }) =>
        observation.factFingerprint === facts.factFingerprint &&
        (membership.requestFingerprint === null ||
          membership.requestFingerprint === facts.requestFingerprint),
    );
  const submitted = retains(row) ? undefined : row.submitted.find(retains);
  return submitted ? { ...row, ...submitted } : row;
}

const reexportedPosition = (
  identity: PreparedRow["identity"],
  owner: Pick<Owner, "identityScope">,
) => identity?.kind === "positioned" && identity.scope !== owner.identityScope;

function chooseRows(
  prepared: PreparedRow[],
  { members, byKey, retained, existingBatch }: SourceIntakeLoaded,
): ChosenRow[] {
  const chosen = prepared.map((incoming): ChosenRow => {
    // A parser-supplied ordinal cannot retroactively attest an old collection.
    // Refuse even an ignored twin before a new occurrence could authorize money.
    if (
      incoming.identity?.kind === "positioned" &&
      members.some(
        (member) =>
          member.membership.rowPosition === null &&
          (member.observation.factFingerprint === incoming.factFingerprint ||
            member.legacyAlias === incoming.legacyExternalId),
      )
    )
      constraintViolation(
        "A retained collection has unpositioned evidence; replay cannot attest a new physical position. Retain the original observation and its decisions.",
      );
    if (incoming.identity === null) {
      const retainedMembers = members.filter(
        (member) =>
          member.observation.factFingerprint === incoming.factFingerprint &&
          (member.membership.requestFingerprint === null ||
            member.membership.requestFingerprint ===
              incoming.requestFingerprint),
      );
      if (retainedMembers.length !== 1)
        constraintViolation(
          "New evidence needs attested provider/account IDs or its original physical collection position. A historical replay must identify exactly one retained collection member.",
        );
      const member = retainedMembers[0]!;
      if (member.observation.deletedAt !== null)
        constraintViolation(
          "A tombstoned historical observation cannot be revived by replay.",
        );
      return {
        incoming,
        owner: undefined,
        observation: member.observation,
        member,
      };
    }
    const owner = byKey.get(incoming.key);
    if (owner?.retiredAt)
      constraintViolation(
        "A tombstoned source identity remains reserved and cannot be silently revived.",
      );
    const positionMember =
      incoming.row.rowPosition === undefined
        ? undefined
        : members.find(
            (member) =>
              member.membership.rowPosition === incoming.row.rowPosition,
          );
    const providerMember = owner
      ? members.find((member) => member.observation.eventId === owner.id)
      : undefined;
    const member = positionMember ?? providerMember;
    if (
      member &&
      (member.observation.factFingerprint !== incoming.factFingerprint ||
        (member.membership.requestFingerprint !== null &&
          member.membership.requestFingerprint !==
            incoming.requestFingerprint) ||
        member.observation.eventId !== (owner?.id ?? null) ||
        !owner ||
        (member.membership.rowPosition !== null &&
          incoming.row.rowPosition !== undefined &&
          member.membership.rowPosition !== incoming.row.rowPosition))
    )
      constraintViolation(
        "A retained collection position or provider identity cannot change its original observation facts.",
      );
    if (member?.observation.deletedAt)
      constraintViolation(
        "A retained collection observation is tombstoned; replay cannot replace it.",
      );
    if (member)
      return { incoming, owner, observation: member.observation, member };
    if (owner?.supersededByEventId)
      constraintViolation(
        "New collection evidence cannot revive a replaced source occurrence.",
      );
    const current = owner
      ? retained.find(
          (saved) =>
            saved.id === owner.currentObservationId &&
            saved.factFingerprint === incoming.factFingerprint &&
            saved.deletedAt === null,
        )
      : undefined;
    const reexport =
      incoming.identity.kind === "positioned" &&
      owner &&
      owner.identityScope !== incoming.identity.scope;
    const observation = reexport
      ? undefined
      : (current ??
        (owner
          ? retained.find(
              (saved) =>
                saved.eventId === owner.id &&
                saved.factFingerprint === incoming.factFingerprint &&
                saved.deletedAt === null,
            )
          : undefined));
    if (
      owner?.identityKind === "positioned" &&
      owner.identityScope === incoming.identity.scope &&
      retained.some(
        (saved) =>
          saved.eventId === owner.id &&
          saved.factFingerprint !== incoming.factFingerprint,
      )
    )
      constraintViolation(
        "A positioned occurrence cannot change the frozen facts of its original collection row.",
      );
    return { incoming, owner, observation, member: undefined };
  });
  if (existingBatch?.completedAt && chosen.some((row) => !row.member))
    constraintViolation(
      "A completed collection cannot admit additional observations.",
    );
  return chosen;
}

const ownerRefOf = (row: ChosenRow): OwnerRef | null =>
  row.owner
    ? { id: row.owner.id, shortcode: row.owner.shortcode }
    : row.incoming.identity
      ? { minted: row.incoming.key }
      : null;

const ownerRefKey = (ref: OwnerRef | null) =>
  ref === null ? null : "minted" in ref ? `minted:${ref.minted}` : ref.id;

const requiredOwner = (row: ChosenRow): OwnerRef =>
  ownerRefOf(row) ??
  constraintViolation("A new observation requires proven source identity.");

const observationRefOf = (row: ChosenRow): ObservationRef =>
  row.observation
    ? { id: row.observation.id }
    : {
        minted: {
          owner: requiredOwner(row),
          factFingerprint: row.incoming.factFingerprint,
        },
      };

const observationRefKey = (ref: ObservationRef) =>
  "id" in ref
    ? ref.id
    : `minted:${ownerRefKey(ref.minted.owner)}|${ref.minted.factFingerprint}`;

function resolveIntakeAccountId(
  source: string,
  row: Row,
  accounts: readonly IntakeAccountCandidate[] | undefined,
): Owner["accountId"] {
  if (!accounts?.length) return null;
  const match = matchStatementAccount(
    {
      source,
      descriptor: row.accountDescriptor,
      providerAccountId: statementProviderAccountId(
        source,
        row.providerAccountId,
        row.providerData,
      ),
      date: row.statementDate,
    },
    accounts,
  );
  return match.kind === "matched" ? match.account.id : null;
}

/** The columns head selection reads; a minted occurrence starts at the column defaults. */
type HeadState = Pick<
  Owner,
  | "identityScope"
  | "accountId"
  | "acceptedTransactionId"
  | "currentObservationId"
  | "reviewState"
  | "withdrawnAt"
  | "lastObservedAt"
  | "version"
> & { id: string };

/**
 * Whether an incoming row says exactly what a stored observation says once the
 * stored row's description is also read from its payload. Observations retained
 * before intake did so keep the caller's text, and a different fingerprint.
 */
function restatesObservation(
  source: string,
  saved: Observation,
  { row, factFingerprint }: PreparedRow,
): boolean {
  if (saved.factFingerprint === factFingerprint) return true;
  return (
    saved.providerTransactionId === (row.providerTransactionId ?? null) &&
    saved.providerAccountId === (row.providerAccountId ?? null) &&
    saved.accountDescriptor === row.accountDescriptor &&
    saved.statementDate === row.statementDate &&
    saved.providerAmount === moneyToMinor(row.providerAmount) &&
    saved.merchant === row.merchant &&
    saved.sourceCategory === row.sourceCategory &&
    saved.providerStatus === row.providerStatus &&
    saved.providerNotes === row.providerNotes &&
    monarchPayloadDescription(source, {
      ...saved,
      providerData: z.json().parse(saved.providerData),
    }) === row.rawDescription
  );
}

type RevisionFacts = Pick<
  Observation,
  | "accountDescriptor"
  | "statementDate"
  | "merchant"
  | "rawDescription"
  | "sourceCategory"
  | "providerStatus"
  | "providerNotes"
> & {
  amount: bigint;
  providerAccountId?: string | null;
  providerData?: unknown;
};

/**
 * Whether two versions of one provider event differ only in how Monarch words
 * the description, and the wording cannot change how the charge books. The
 * status may stay or settle from unknown to posted, never regress. An
 * unresolved account must read the same as a bank account and as a card.
 */
function rewordsDescription(
  source: string,
  from: RevisionFacts,
  to: RevisionFacts,
  account: IntakeAccountCandidate | undefined,
): boolean {
  if (
    from.amount !== to.amount ||
    from.statementDate !== to.statementDate ||
    from.accountDescriptor !== to.accountDescriptor ||
    from.merchant !== to.merchant ||
    from.sourceCategory !== to.sourceCategory ||
    from.providerNotes !== to.providerNotes ||
    (from.providerStatus !== to.providerStatus &&
      !(from.providerStatus === null && to.providerStatus === "posted")) ||
    statementProviderAccountId(
      source,
      from.providerAccountId,
      from.providerData,
    ) !==
      statementProviderAccountId(source, to.providerAccountId, to.providerData)
  )
    return false;
  const before = resolveRawDescription(from);
  const after = resolveRawDescription(to);
  if (isAuthorizationHold(before) || isAuthorizationHold(after)) return false;
  if (account?.identity.kind === "loan") return false;
  const accountKinds = account
    ? [account.identity.kind]
    : (["bank_account", "credit_card"] as const);
  return accountKinds.every((accountKind) => {
    const [was, is] = [before, after].map((rawDescription) =>
      statementTransactionKind({
        sourceCategory: from.sourceCategory,
        merchant: from.merchant,
        amountMinor: from.amount,
        accountKind,
        rawDescription,
      }),
    );
    return was!.kind === is!.kind && was!.kindSource === is!.kindSource;
  });
}

type RowOutcome = {
  row: ChosenRow;
  /** The stored occurrence, found even for a replay that proves no identity. */
  stored: Owner | undefined;
  /** The occurrence's stored review state once this row is applied. */
  reviewState: Owner["reviewState"];
  change: HeadChange | null;
};

function planHeads(
  chosen: ChosenRow[],
  {
    retained,
    observedAt,
    source,
    accounts,
    supersededIds,
    locked,
  }: SourceIntakeLoaded,
  explicitlyObserved: boolean,
): RowOutcome[] {
  // oxlint-disable-next-line complexity -- Head selection combines evidence, ordering, withdrawal and conflict fences.
  return chosen.map((row): RowOutcome => {
    const ownerRef = ownerRefOf(row);
    const stored =
      row.owner ??
      locked.find((owner) => owner.id === row.observation?.eventId);
    if (!ownerRef || row.member)
      return {
        row,
        stored,
        reviewState: stored?.reviewState ?? "ready",
        change: null,
      };
    const resolvedAccountId = resolveIntakeAccountId(
      source,
      row.incoming.row,
      accounts,
    );
    const owner: HeadState = row.owner ?? {
      id: ownerRefKey(ownerRef)!,
      identityScope: row.incoming.identity!.scope,
      accountId: resolvedAccountId,
      acceptedTransactionId: null,
      currentObservationId: null,
      reviewState: "ready",
      withdrawnAt: null,
      lastObservedAt: observedAt,
      version: 1,
    };
    const accountId = owner.accountId ?? resolvedAccountId;
    const accountFilled =
      row.owner !== undefined &&
      row.owner.accountId === null &&
      accountId !== null;
    const observation = observationRefOf(row);
    const observationId = "id" in observation ? observation.id : undefined;
    const differentFacts =
      owner.currentObservationId !== null &&
      owner.currentObservationId !== observationId &&
      retained.find((saved) => saved.id === owner.currentObservationId)
        ?.factFingerprint !== row.incoming.factFingerprint;
    const current = retained.find(
      (saved) => saved.id === owner.currentObservationId,
    );
    const claims = providerIdentityClaims(row.incoming.row.providerData);
    const account =
      row.incoming.row.providerAccountId ?? claims.accounts[0] ?? null;
    const identityConflict =
      row.incoming.identity?.kind === "provider" &&
      (claims.malformed ||
        new Set(claims.accounts).size > 1 ||
        claims.providerIds.some(
          (id) => id !== row.incoming.row.providerTransactionId,
        ) ||
        claims.accounts.some((id) => account != null && id !== account) ||
        (account != null &&
          retained.some(
            (saved) =>
              saved.eventId === owner.id &&
              [
                saved.providerAccountId,
                ...providerIdentityClaims(z.json().parse(saved.providerData))
                  .accounts,
              ].some((id) => id != null && id !== account),
          )));
    const sameAmount =
      current !== undefined &&
      String(current.amount) ===
        String(moneyToMinor(-row.incoming.row.providerAmount));
    const sameFinancialFacts =
      row.incoming.identity?.kind === "provider" &&
      current &&
      sameAmount &&
      current.statementDate === row.incoming.row.statementDate &&
      current.rawDescription === row.incoming.row.rawDescription &&
      current.accountDescriptor === row.incoming.row.accountDescriptor &&
      (current.providerAccountId == null ||
        account == null ||
        current.providerAccountId === account);
    const currentHold =
      current !== undefined &&
      isAuthorizationHold(resolveRawDescription(current));
    const incomingHold = isAuthorizationHold(
      resolveRawDescription(row.incoming.row),
    );
    const stalePendingReplay =
      row.incoming.identity?.kind === "provider" &&
      !identityConflict &&
      owner.reviewState === "ready" &&
      owner.withdrawnAt === null &&
      current &&
      (incomingHold ||
        (current.providerStatus === "posted" &&
          row.incoming.row.providerStatus === "pending")) &&
      (observedAt < owner.lastObservedAt ||
        // A hold seen again is current news, unless a charge replaced it.
        (!(currentHold && incomingHold) &&
          (row.observation !== undefined || Boolean(sameFinancialFacts)))) &&
      // An old hold may carry the account's former label.
      (current.accountDescriptor === row.incoming.row.accountDescriptor ||
        (incomingHold &&
          account !== null &&
          current.providerAccountId === account)) &&
      (current.providerAccountId == null ||
        account == null ||
        current.providerAccountId === account);
    const annotationsOnly = Boolean(sameFinancialFacts) && !stalePendingReplay;
    const incomingFacts: RevisionFacts = {
      ...row.incoming.row,
      amount: moneyToMinor(-row.incoming.row.providerAmount),
    };
    const matchedAccount = accounts?.find(
      (candidate) => candidate.id === accountId,
    );
    const orderable =
      differentFacts &&
      current !== undefined &&
      row.incoming.identity?.kind === "provider" &&
      !identityConflict &&
      owner.reviewState === "ready";
    // Evidence this event already settled: a version a member replaced, or an
    // earlier wording of the head. Seeing it again orders nothing.
    const settledReplay =
      differentFacts &&
      !identityConflict &&
      (retained.some(
        (saved) =>
          saved.eventId === owner.id &&
          supersededIds.has(saved.id) &&
          restatesObservation(source, saved, row.incoming),
      ) ||
        (orderable &&
          row.observation !== undefined &&
          rewordsDescription(source, incomingFacts, current, matchedAccount)));
    const reworded =
      orderable &&
      row.observation === undefined &&
      owner.withdrawnAt === null &&
      explicitlyObserved &&
      observedAt > owner.lastObservedAt &&
      // A merchant name standing in for a missing description replaces nothing.
      !row.incoming.describedByMerchant &&
      rewordsDescription(source, current, incomingFacts, matchedAccount);
    // Only this reading of the description is new, not what Monarch said.
    const restated =
      !identityConflict &&
      current !== undefined &&
      restatesObservation(source, current, row.incoming);
    // An unknown or pending status never takes the head back from a posted one.
    const statusRegression =
      current?.providerStatus === "posted" &&
      row.incoming.row.providerStatus !== "posted";
    // Any later row follows a hold: a new hold, or the charge that settles it.
    const pendingToPosted =
      !stalePendingReplay &&
      row.incoming.identity?.kind === "provider" &&
      !identityConflict &&
      owner.reviewState === "ready" &&
      owner.withdrawnAt === null &&
      observedAt > owner.lastObservedAt &&
      current &&
      (currentHold ||
        (current.providerStatus === "pending" &&
          row.incoming.row.providerStatus === "posted")) &&
      (owner.acceptedTransactionId === null || sameAmount) &&
      current.accountDescriptor === row.incoming.row.accountDescriptor &&
      (current.providerAccountId == null ||
        account == null ||
        current.providerAccountId === account);
    const orderedRevision =
      differentFacts &&
      !settledReplay &&
      ((annotationsOnly &&
        !statusRegression &&
        observedAt > owner.lastObservedAt) ||
        pendingToPosted ||
        reworded);
    const disputed =
      differentFacts &&
      !settledReplay &&
      !annotationsOnly &&
      !pendingToPosted &&
      !stalePendingReplay &&
      !reworded &&
      !restated &&
      owner.reviewState === "ready";
    const head: ObservationRef | null = !row.owner
      ? observation
      : orderedRevision ||
          (reexportedPosition(row.incoming.identity, owner) &&
            !differentFacts &&
            observedAt > owner.lastObservedAt)
        ? observation
        : disputed && owner.withdrawnAt === null
          ? null
          : owner.currentObservationId === null
            ? null
            : { id: owner.currentObservationId };
    const reviewState =
      owner.reviewState !== "ready" &&
      owner.reviewState !== "revision_order_unknown"
        ? owner.reviewState
        : identityConflict
          ? "identity_conflict"
          : owner.withdrawnAt !== null && observedAt > owner.withdrawnAt
            ? "reappeared"
            : disputed
              ? "revision_order_unknown"
              : owner.reviewState;
    const headId = head === null ? null : "id" in head ? head.id : undefined;
    const semantic =
      row.owner !== undefined &&
      (headId !== owner.currentObservationId ||
        reviewState !== owner.reviewState);
    const lastObservedAt =
      stalePendingReplay ||
      (settledReplay && owner.withdrawnAt === null) ||
      owner.lastObservedAt >= observedAt
        ? owner.lastObservedAt
        : observedAt;
    if (
      row.owner &&
      !semantic &&
      !accountFilled &&
      lastObservedAt.getTime() === owner.lastObservedAt.getTime()
    )
      return { row, stored, reviewState, change: null };
    return {
      row,
      stored,
      reviewState,
      change: {
        owner: ownerRef,
        head,
        accountId,
        reviewState,
        lastObservedAt,
        version: owner.version + (semantic ? 1 : 0),
      },
    };
  });
}

/** Every event this request names whose stored review state is, or becomes, a hold. */
function planConflicts(
  outcomes: RowOutcome[],
  confirmedWithdrawals: readonly string[],
  { locked, retained }: SourceIntakeLoaded,
): PlannedConflict[] {
  const conflicts = new Map<string, PlannedConflict>();
  for (const { row, stored, reviewState } of outcomes) {
    if (reviewState === "ready") continue;
    const event = stored
      ? { id: stored.id, shortcode: stored.shortcode }
      : requiredOwner(row);
    const observation = observationRefOf(row);
    conflicts.set(ownerRefKey(event)!, {
      event,
      observation:
        "minted" in observation
          ? observation
          : { shortcode: row.observation!.shortcode },
      providerTransactionId:
        stored?.providerIdentity ??
        row.incoming.row.providerTransactionId ??
        null,
      reason: reviewState,
      status: stored?.reviewState === reviewState ? "existing" : "new",
    });
  }
  for (const owner of locked) {
    if (
      owner.reviewState === "ready" ||
      conflicts.has(owner.id) ||
      !confirmedWithdrawals.includes(owner.providerIdentity ?? "")
    )
      continue;
    const head = retained.find((row) => row.id === owner.currentObservationId);
    conflicts.set(owner.id, {
      event: { id: owner.id, shortcode: owner.shortcode },
      observation: head ? { shortcode: head.shortcode } : null,
      providerTransactionId: owner.providerIdentity,
      reason: owner.reviewState,
      status: "existing",
    });
  }
  return [...conflicts.values()];
}

/** Name each conflict's records, given the shortcodes of whatever this run minted. */
export const conflictReceipts = (
  conflicts: readonly PlannedConflict[],
  minted: {
    event: (ref: Extract<OwnerRef, { minted: unknown }>) => string | null;
    observation: (ref: MintedObservationRef) => string | null;
  },
): SourceTransactionRecordConflict[] => {
  const code = (shortcode: string | null) =>
    shortcode === null
      ? null
      : parseShortcodeFor("sourceTransactionRecord", shortcode);
  return conflicts.map(({ event, observation, ...conflict }) => ({
    eventId: code("minted" in event ? minted.event(event) : event.shortcode),
    observationId: code(
      observation && "minted" in observation
        ? minted.observation(observation)
        : (observation?.shortcode ?? null),
    ),
    ...conflict,
  }));
};

function statementSignWarning(
  rows: ReadonlyArray<{ providerAmount: number }>,
): string | null {
  const positive = rows.filter((row) => row.providerAmount > 0).length;
  return rows.length >= 20 && positive / rows.length > 0.9
    ? `${positive} of ${rows.length} rows have a positive providerAmount. Charges must be submitted negative; check the export sign convention. Legitimate if this collection is income or refunds.`
    : null;
}

function planWithdrawals(
  input: RecordSourceTransactionRecordsInput,
  { source, locked, retained, observedAt }: SourceIntakeLoaded,
  chosen: ChosenRow[],
  completed: boolean,
  rowCountStored: number,
): { refusal: string } | { owners: Owner[] } {
  if (!input.confirmedWithdrawals.length) return { owners: [] };
  const coverage = input.import.coverage;
  if (
    !completed ||
    !coverage ||
    coverage.visibility !== "all" ||
    input.import.rowCountDeclared !== rowCountStored
  )
    return {
      refusal:
        "Withdrawals require a completed, exhaustive rechecked account window.",
    };
  const withdrawals = locked.filter(
    (owner) =>
      owner.source === source &&
      owner.identityKind === "provider" &&
      input.confirmedWithdrawals.includes(owner.providerIdentity!),
  );
  if (withdrawals.length !== input.confirmedWithdrawals.length)
    return {
      refusal:
        "Every confirmed withdrawal must identify a retained occurrence in the proven account scope.",
    };
  for (const owner of withdrawals) {
    const head = retained.find((row) => row.id === owner.currentObservationId);
    // A provider id is unique without its account; a missing account is not another account.
    if (
      !head ||
      (head.providerAccountId !== null &&
        head.providerAccountId !== coverage.account) ||
      head.statementDate < coverage.from ||
      head.statementDate > coverage.to ||
      owner.lastObservedAt > observedAt ||
      chosen.some((row) => row.owner?.id === owner.id)
    )
      return {
        refusal:
          "The confirmed removal is observed, newer, unresolved, or outside the collection scope.",
      };
  }
  return { owners: withdrawals.filter((owner) => owner.withdrawnAt === null) };
}

/** Intake changes evidence/head state only. Unknown revision order never changes accepted money. */
export function planSourceIntake(
  input: RecordSourceTransactionRecordsInput,
  rows: PreparedRow[],
  loaded: SourceIntakeLoaded,
): SourceIntakePlan {
  const { source, existingBatch, observedAt, members, byKey, locked } = loaded;
  const prepared = rows.map((row) => retainedSubmission(row, members));
  const chosen = chooseRows(prepared, loaded);
  const novel = chosen.filter((row) => !row.observation);
  const revised = chosen.filter(
    (row) =>
      row.owner &&
      row.owner.currentObservationId &&
      row.observation?.id !== row.owner.currentObservationId,
  );
  const refreshed = chosen.filter(
    (row) =>
      row.owner &&
      row.observation?.id === row.owner.currentObservationId &&
      row.owner.lastObservedAt < observedAt,
  );
  const rowOutcomes = planHeads(
    chosen,
    loaded,
    input.import.observedAt !== undefined,
  );
  const conflicts = planConflicts(
    rowOutcomes,
    input.confirmedWithdrawals,
    loaded,
  );
  const receipt: SourceIntakeReceipt = {
    batchId: existingBatch?.id ?? null,
    batchCreated: false,
    dryRun: input.dryRun,
    inserted: novel.length,
    unchanged: chosen.length - novel.length,
    alreadyInThisBatch: chosen.filter((row) => row.member).length,
    alreadyInAnotherBatch: chosen.filter(
      (row) => row.observation && !row.member,
    ).length,
    rowCountStored: members.length,
    completed:
      existingBatch?.completedAt !== null && existingBatch !== undefined,
    revised: revised.length,
    refreshed: refreshed.length,
    withdrawn: 0,
    occurrenceCodes: [],
    signWarning: statementSignWarning(input.rows),
    // Nothing is minted yet, so a dry run leaves those references null.
    conflicts: conflictReceipts(conflicts, {
      event: () => null,
      observation: () => null,
    }),
  };

  /** The occurrence a prepared row lands on, whether stored or minted by this plan. */
  const preparedOwnerKey = (candidate: PreparedRow) =>
    byKey.get(candidate.key)?.id ??
    (candidate.identity ? `minted:${candidate.key}` : null);
  const writes: SourceIntakeWrite[] = [{ kind: "ensure_source", source }];
  if (!existingBatch)
    writes.push({
      kind: "insert_batch",
      values: {
        ...input.import,
        observedAt,
        coverage: input.import.coverage ?? null,
      },
    });
  if (novel.length)
    writes.push({
      kind: "insert_observations",
      rows: novel.map((row) => {
        const { incoming } = row;
        const owner = requiredOwner(row);
        // Every observation of one event and fact set shares the first prepared row's aliases.
        const aliasSource =
          prepared.find(
            (candidate) =>
              preparedOwnerKey(candidate) === ownerRefKey(owner) &&
              candidate.factFingerprint === incoming.factFingerprint,
          ) ?? incoming;
        const identity =
          aliasSource.identity ??
          constraintViolation(
            "A new observation requires proven source identity.",
          );
        const anchor: MintedAnchor | undefined =
          !row.owner && incoming.identity !== null
            ? {
                key: incoming.key,
                positionedInBatch: incoming.identity.kind === "positioned",
                values: {
                  accountId: resolveIntakeAccountId(
                    source,
                    incoming.row,
                    loaded.accounts,
                  ),
                  identityKind: incoming.identity.kind,
                  identityScope: incoming.identity.scope,
                  providerIdentity: incoming.identity.providerId,
                  physicalPosition: incoming.identity.position,
                  identityProof:
                    incoming.identity.kind === "provider"
                      ? {
                          kind: "raw_provider_ids",
                          source,
                          account: incoming.row.providerAccountId ?? null,
                          provider: incoming.identity.providerId!,
                        }
                      : {
                          kind: "original_collection_position",
                          source,
                          fingerprint: input.import.fingerprint,
                          position: incoming.identity.position!,
                        },
                  reviewState: "ready",
                  version: 1,
                  lastObservedAt: observedAt,
                },
              }
            : undefined;
        return {
          owner,
          anchor,
          factFingerprint: incoming.factFingerprint,
          values: {
            ...incoming.row,
            source,
            rawDescription: resolveRawDescription(incoming.row),
            factFingerprint: incoming.factFingerprint,
            providerTransactionId: incoming.row.providerTransactionId ?? null,
            providerAccountId: incoming.row.providerAccountId ?? null,
            providerData: incoming.row.providerData ?? null,
            amount: moneyToMinor(-incoming.row.providerAmount),
            providerAmount: moneyToMinor(incoming.row.providerAmount),
          },
          aliases: {
            externalId: aliasSource.externalId,
            legacyExternalId: aliasSource.legacyExternalId,
            scopeEvidence: {
              identityKind: identity.kind,
              scope: identity.scope,
            },
          },
        };
      }),
    });
  const headChanges = rowOutcomes.flatMap(({ change }) =>
    change ? [change] : [],
  );
  if (headChanges.length)
    writes.push({ kind: "update_heads", changes: headChanges });
  const memberships = chosen.map((row): PlannedMembership => ({
    observation: observationRefOf(row),
    rowPosition: row.incoming.row.rowPosition ?? null,
    requestFingerprint: row.incoming.requestFingerprint,
  }));
  if (memberships.length)
    writes.push({ kind: "upsert_memberships", rows: memberships });
  writes.push({ kind: "audit_occurrences", before: locked });
  if (novel.length) writes.push({ kind: "audit_new_observations" });

  const priorMemberIds = members.map(
    (member) => member.membership.statementRowId,
  );
  const rowCountStored = new Set([
    ...priorMemberIds,
    ...memberships.map((membership) =>
      observationRefKey(membership.observation),
    ),
  ]).size;
  const chosenOwners = chosen.flatMap((row) => {
    const owner = ownerRefOf(row);
    return owner ? [owner] : [];
  });
  const withdrawalCodes = locked
    .filter((owner) =>
      input.confirmedWithdrawals.includes(owner.providerIdentity ?? ""),
    )
    .map((owner) => owner.shortcode);
  const outcome = {
    batchCreated: !existingBatch,
    rowCountStored,
    completed:
      existingBatch?.completedAt !== null && existingBatch !== undefined,
    withdrawn: 0,
    chosenOwners,
    withdrawalCodes,
    conflicts,
  };
  const plan = { writes, receipt, outcome };
  if (input.complete && !outcome.completed) {
    if (
      !input.import.coverage ||
      input.import.rowCountDeclared === null ||
      input.import.rowCountDeclared !== rowCountStored
    ) {
      writes.push({
        kind: "refuse",
        message:
          "Completion requires explicit coverage and every declared occurrence, including zero values.",
      });
      return plan;
    }
    writes.push({ kind: "complete_batch" });
    outcome.completed = true;
  }
  const withdrawals = planWithdrawals(
    input,
    loaded,
    chosen,
    outcome.completed,
    rowCountStored,
  );
  if ("refusal" in withdrawals) {
    writes.push({ kind: "refuse", message: withdrawals.refusal });
    return plan;
  }
  for (const owner of withdrawals.owners)
    writes.push({ kind: "withdraw_occurrence", owner, at: observedAt });
  outcome.withdrawn = withdrawals.owners.length;
  if (novel.length || headChanges.length || outcome.withdrawn)
    writes.push({ kind: "record_change" });
  writes.push({ kind: "audit_batch", before: existingBatch, priorMemberIds });
  return plan;
}
