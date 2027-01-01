import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  RecordSourceTransactionRecordsInput,
  SourceTransactionRecordConflict,
} from "@cubby/schemas/source-transaction-record";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { z } from "zod";

import type { BankAccountCandidate } from "~/domains/financial-transaction/server/policy/bank-identity";
import {
  bankDecisionSubjects,
  resolveBankAccountWithDecisions,
  type BankDecisionRecord,
} from "~/domains/financial-transaction/server/policy/bank-reconciliation";
import { isAuthorizationHold } from "~/domains/financial-transaction/server/policy/bank-status";
import { matchStatementAccount } from "~/domains/financial-transaction/server/policy/statement-account";
import {
  providerIdentityClaims,
  statementProviderAccountId,
} from "~/domains/transaction-import/server/policy/source-transaction-record-identity";
import { statementWordingsBookAlike } from "~/domains/transaction-import/server/policy/statement-transaction-kind";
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

type RawDescriptionEvidence = {
  source?: string | null;
  providerTransactionId?: string | null;
  providerAccountId?: string | null;
  rawDescription: string | null | undefined;
  merchant?: string | null;
  providerData?: unknown;
};

const originalPayloadDescription = (
  payload: z.infer<typeof rawDescriptionPayload> | undefined,
): string | null =>
  nonEmptyText(payload?.original_description) ??
  nonEmptyText(payload?.transaction?.original_description) ??
  nonEmptyText(payload?.originalStatement) ??
  nonEmptyText(payload?.transaction?.originalStatement);

/** Keep the bank's descriptor separate from a display merchant. */
export function resolveRawDescription(row: RawDescriptionEvidence): string {
  const { source, rawDescription, providerData } = row;
  if (source === "monarch") {
    return (
      monarchPayloadDescriptions(source, row)?.original ??
      (nonEmptyText(rawDescription) ? rawDescription! : "")
    );
  }
  if (nonEmptyText(rawDescription)) return rawDescription!;
  const { data: payload } = rawDescriptionPayload.safeParse(providerData);
  return originalPayloadDescription(payload) ?? "";
}

/** The pre-normalization compatibility value used only to replay immutable batches. */
export function legacyRawDescription({
  rawDescription,
  merchant,
  providerData,
}: RawDescriptionEvidence): string {
  if (nonEmptyText(rawDescription)) return rawDescription!;
  const parsed = rawDescriptionPayload.safeParse(providerData);
  const payload = parsed.success ? parsed.data : null;
  const nestedTx = payload?.transaction ?? null;
  const payloadMerchant =
    typeof payload?.merchant === "string"
      ? payload.merchant
      : payload?.merchant?.name;
  const candidates = [
    payload?.cleansed_description,
    nestedTx?.cleansed_description,
    payload?.original_description,
    nestedTx?.original_description,
    payload?.originalStatement,
    nestedTx?.originalStatement,
    payload?.plaidName,
    nestedTx?.plaidName,
    payload?.merchantName,
    nestedTx?.merchantName,
    payloadMerchant,
    merchant,
  ];
  for (const candidate of candidates) {
    const text = nonEmptyText(candidate);
    if (text) return text;
  }
  return rawDescription ?? "";
}

/**
 * The description Monarch's own payload gives an ID-backed row, which outranks
 * the caller's copy of it. Null unless the payload is the very transaction the
 * row names, on an account that does not contradict it.
 */
export function monarchPayloadDescriptions(
  source: string,
  row: RawDescriptionEvidence,
) {
  const id = row.providerTransactionId;
  if (source !== "monarch" || !id) return null;
  const payload = rawDescriptionPayload.safeParse(row.providerData);
  if (!payload.success || payload.data.transaction?.id !== id) return null;
  const claims = providerIdentityClaims(
    z.json().safeParse(row.providerData).data,
  );
  const accounts = new Set(claims.accounts);
  if (row.providerAccountId) accounts.add(row.providerAccountId);
  if (
    claims.malformed ||
    accounts.size > 1 ||
    claims.providerIds.some((claimed) => claimed !== id)
  )
    return null;
  const original = originalPayloadDescription(payload.data);
  const cleansed = nonEmptyText(payload.data.transaction.cleansed_description);
  const raw = nonEmptyText(row.rawDescription);
  // Display cleanup cannot fill a blank original or hide a caller's hold.
  const preferred =
    original ?? (raw && !isAuthorizationHold(raw) ? cleansed : null);
  return { original, cleansed, preferred };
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
  /**
   * The same row before intake took the payload's description. A collection
   * retained under those facts still replays exactly.
   */
  submitted: FrozenFacts[];
};

type IntakeAccountCandidate = Omit<BankAccountCandidate, "id"> & {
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
  /** What outranks an event's own `accountId`, as booking reads it, newest first. */
  accountDecisions: readonly BankDecisionRecord[];
  acceptedAccountIds: ReadonlyMap<string, string>;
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
    conflicts: PlannedConflict[];
  };
};

type ChosenRow = {
  incoming: PreparedRow;
  owner: Owner | undefined;
  /**
   * The stored version this row repeats. Its fingerprint differs only when it
   * was retained before intake read descriptions from the payload.
   */
  observation: Observation | undefined;
  member: Member | undefined;
  conflictingReplay?: boolean;
};

type ReplayRow = PreparedRow & { submittedHold: boolean };

/**
 * Whether a collection member was retained from exactly this submission. The
 * request fingerprint covers the facts, and says so even for a member that
 * joined an earlier reading of the same payload.
 */
const memberRepeats = (
  { observation, membership }: Member,
  facts: FrozenFacts,
): boolean =>
  membership.requestFingerprint === null
    ? observation.factFingerprint === facts.factFingerprint
    : membership.requestFingerprint === facts.requestFingerprint;

/** A collection retained before intake took the payload's description replays under its own facts. */
function retainedSubmission(
  source: string,
  row: PreparedRow,
  members: Member[],
): ReplayRow {
  const retains = (facts: FrozenFacts) =>
    members.some((member) => memberRepeats(member, facts));
  const submitted = retains(row) ? undefined : row.submitted.find(retains);
  return {
    ...row,
    ...submitted,
    submittedHold: isAuthorizationHold(
      resolveRawDescription({ ...row.row, source }),
    ),
  };
}

const conflictsWithRetainedHold = (
  incoming: ReplayRow,
  observation: Observation,
) =>
  incoming.submittedHold !==
  isAuthorizationHold(resolveRawDescription(observation));

const reexportedPosition = (
  identity: PreparedRow["identity"],
  owner: Pick<Owner, "identityScope">,
) => identity?.kind === "positioned" && identity.scope !== owner.identityScope;

function chooseRows(
  prepared: ReplayRow[],
  { source, members, byKey, retained, existingBatch }: SourceIntakeLoaded,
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
      const retainedMembers = members.filter((member) =>
        memberRepeats(member, incoming),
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
        conflictingReplay: conflictsWithRetainedHold(
          incoming,
          member.observation,
        ),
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
      (!memberRepeats(member, incoming) ||
        !owner ||
        member.observation.eventId !== owner.id ||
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
      return {
        incoming,
        owner,
        observation: member.observation,
        member,
        conflictingReplay: conflictsWithRetainedHold(
          incoming,
          member.observation,
        ),
      };
    if (owner?.supersededByEventId)
      constraintViolation(
        "New collection evidence cannot revive a replaced source occurrence.",
      );
    // The current version first, then the others in arrival order.
    const versions = owner
      ? retained
          .filter(
            (saved) => saved.eventId === owner.id && saved.deletedAt === null,
          )
          .sort(
            (a, b) =>
              Number(b.id === owner.currentObservationId) -
              Number(a.id === owner.currentObservationId),
          )
      : [];
    const observation =
      owner && reexportedPosition(incoming.identity, owner)
        ? undefined
        : (versions.find((saved) =>
            matchesStoredFacts(source, saved, incoming),
          ) ??
          versions.find((saved) =>
            restatesObservation(source, saved, incoming),
          ));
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

const intakeStatementRow = (source: string, row: Row) => ({
  source,
  descriptor: row.accountDescriptor,
  providerAccountId: statementProviderAccountId(
    source,
    row.providerAccountId,
    row.providerData,
  ),
  date: row.statementDate,
});

function resolveIntakeAccountId(
  source: string,
  row: Row,
  accounts: readonly IntakeAccountCandidate[] | undefined,
): Owner["accountId"] {
  if (!accounts?.length) return null;
  const match = matchStatementAccount(
    intakeStatementRow(source, row),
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

/** Older frozen facts can have the same stored text and different bank originals. */
const matchesStoredFacts = (
  source: string,
  saved: Observation,
  incoming: PreparedRow,
): boolean =>
  saved.factFingerprint === incoming.factFingerprint &&
  resolveRawDescription(saved) ===
    resolveRawDescription({ ...incoming.row, source });

/** Older rows can also express the same payload facts under a different fingerprint. */
function restatesObservation(
  source: string,
  saved: Observation,
  incoming: PreparedRow,
): boolean {
  if (matchesStoredFacts(source, saved, incoming)) return true;
  const { row } = incoming;
  if (
    isAuthorizationHold(resolveRawDescription(saved)) !==
    isAuthorizationHold(resolveRawDescription({ ...row, source }))
  )
    return false;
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
    monarchPayloadDescriptions(source, saved)?.preferred === row.rawDescription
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
  providerTransactionId?: string | null;
  providerAccountId?: string | null;
  providerData?: unknown;
};

/**
 * The account booking would use for this event while `recordId` is its current
 * observation, or none when it is unproven.
 */
function effectiveAccount(
  {
    source,
    accounts,
    accountDecisions,
    acceptedAccountIds,
  }: SourceIntakeLoaded,
  owner: Pick<Owner, "accountId" | "acceptedTransactionId"> & { id: string },
  recordId: string | null,
  row: Row,
): IntakeAccountCandidate | undefined {
  const subjects = bankDecisionSubjects({
    ownerId: owner.id,
    recordId,
    acceptedTransactionId: owner.acceptedTransactionId,
  });
  const resolution = resolveBankAccountWithDecisions({
    decisions: accountDecisions.filter((choice) =>
      subjects.includes(choice.subject),
    ),
    existingTransactionAccountId:
      acceptedAccountIds.get(owner.acceptedTransactionId ?? "") ?? null,
    ownerAccountId: owner.accountId,
    statementRow: intakeStatementRow(source, row),
    accounts: accounts ?? [],
  });
  return resolution.kind === "resolved" ? resolution.account : undefined;
}

/**
 * Whether two versions of one provider event differ only in how Monarch words
 * the description, and the wording cannot change how the charge books. The
 * status may stay or settle from unknown to posted, never regress. Without a
 * proven account no wording is known to be harmless, and a loan reads its
 * movement from the wording.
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
  const before = resolveRawDescription({ ...from, source });
  const after = resolveRawDescription({ ...to, source });
  if (isAuthorizationHold(before) || isAuthorizationHold(after)) return false;
  // A blank stored description already books under its payload's text.
  if (before === after) return true;
  if (!account || account.identity.kind === "loan") return false;
  return statementWordingsBookAlike(
    {
      sourceCategory: from.sourceCategory,
      merchant: from.merchant,
      amountMinor: from.amount,
      accountKind: account.identity.kind,
    },
    before,
    after,
  );
}

type RowOutcome = {
  /** Without its `observation` when the row must be stored as a new version. */
  row: ChosenRow;
  /** The stored occurrence, found even for a replay that proves no identity. */
  stored: Owner | undefined;
  /** The occurrence's stored review state once this row is applied. */
  reviewState: Owner["reviewState"];
  change: HeadChange | null;
};

function conflictingReplayOutcome(
  row: ChosenRow,
  stored: Owner | undefined,
): RowOutcome | undefined {
  if (!row.conflictingReplay) return;
  // Hold a current occurrence without rewriting its retained observation or membership.
  if (
    !stored ||
    (stored.reviewState === "ready" &&
      stored.currentObservationId !== row.observation?.id)
  )
    constraintViolation(
      "This retained collection now describes the observation differently as an authorization hold. Submit the new evidence in a separate collection.",
    );
  if (stored.reviewState === "ready") {
    return {
      row,
      stored,
      reviewState: "revision_order_unknown",
      change: {
        owner: { id: stored.id, shortcode: stored.shortcode },
        head: null,
        accountId: stored.accountId,
        reviewState: "revision_order_unknown",
        lastObservedAt: stored.lastObservedAt,
        version: stored.version + 1,
      },
    };
  }
}

function readProviderIdentity(
  row: ChosenRow,
  owner: HeadState,
  retained: SourceIntakeLoaded["retained"],
) {
  const claims = providerIdentityClaims(row.incoming.row.providerData);
  const account =
    row.incoming.row.providerAccountId ?? claims.accounts[0] ?? null;
  const conflict =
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
  return { account, conflict };
}

function compareProviderRevisions(
  row: ChosenRow,
  owner: HeadState,
  current: Observation | undefined,
  { source, retained, observedAt }: SourceIntakeLoaded,
  explicitlyObserved: boolean,
  observedLater: boolean,
) {
  const { account, conflict: identityConflict } = readProviderIdentity(
    row,
    owner,
    retained,
  );
  const compatibleProviderAccount =
    current?.providerAccountId == null ||
    account == null ||
    current.providerAccountId === account;
  const sameAmount =
    current !== undefined &&
    String(current.amount) ===
      String(moneyToMinor(-row.incoming.row.providerAmount));
  const currentDescription = current ? resolveRawDescription(current) : "";
  const incomingDescription = resolveRawDescription({
    ...row.incoming.row,
    source,
  });
  const isProviderEvent = row.incoming.identity?.kind === "provider";
  const sameFinancialFacts =
    isProviderEvent &&
    current &&
    sameAmount &&
    current.statementDate === row.incoming.row.statementDate &&
    current.rawDescription === row.incoming.row.rawDescription &&
    currentDescription === incomingDescription &&
    current.accountDescriptor === row.incoming.row.accountDescriptor &&
    compatibleProviderAccount;
  const currentHold = isAuthorizationHold(currentDescription);
  const incomingHold = isAuthorizationHold(incomingDescription);
  const providerHead =
    isProviderEvent &&
    !identityConflict &&
    owner.reviewState === "ready" &&
    owner.withdrawnAt === null &&
    compatibleProviderAccount
      ? current
      : undefined;
  const stalePendingReplay =
    providerHead &&
    (incomingHold ||
      (providerHead.providerStatus === "posted" &&
        row.incoming.row.providerStatus === "pending")) &&
    ((explicitlyObserved && observedAt < owner.lastObservedAt) ||
      // A hold seen again is current news, unless a charge replaced it.
      (!(currentHold && incomingHold) &&
        (row.observation !== undefined || Boolean(sameFinancialFacts)))) &&
    // An old hold may carry the account's former label.
    (providerHead.accountDescriptor === row.incoming.row.accountDescriptor ||
      (incomingHold &&
        account !== null &&
        providerHead.providerAccountId === account));
  const annotationsOnly = Boolean(sameFinancialFacts) && !stalePendingReplay;
  // A row that lost its status never takes the head back from one that had it.
  const statusRegression =
    (current?.providerStatus === "posted" &&
      row.incoming.row.providerStatus !== "posted") ||
    (current?.providerStatus === "pending" &&
      row.incoming.row.providerStatus === null);
  // Any later row follows a hold: a new hold, or the charge that settles it.
  // A hold that only lost its status is neither.
  const pendingToPosted =
    !stalePendingReplay &&
    observedLater &&
    providerHead &&
    ((currentHold && !(incomingHold && statusRegression)) ||
      (providerHead.providerStatus === "pending" &&
        row.incoming.row.providerStatus === "posted")) &&
    (owner.acceptedTransactionId === null || sameAmount) &&
    providerHead.accountDescriptor === row.incoming.row.accountDescriptor;
  return {
    identityConflict,
    stalePendingReplay,
    annotationsOnly,
    statusRegression,
    pendingToPosted,
  };
}

function classifyHeadRevision(
  row: ChosenRow,
  owner: HeadState,
  accountId: HeadState["accountId"],
  loaded: SourceIntakeLoaded,
  explicitlyObserved: boolean,
) {
  const { retained, observedAt, source, supersededIds } = loaded;
  const current = retained.find(
    (saved) => saved.id === owner.currentObservationId,
  );
  const differentFacts =
    owner.currentObservationId !== null &&
    (!current || !matchesStoredFacts(source, current, row.incoming));
  // A collection that states no time proves no order against stored evidence.
  const observedLater = explicitlyObserved && observedAt > owner.lastObservedAt;
  const {
    identityConflict,
    annotationsOnly,
    statusRegression,
    pendingToPosted,
    stalePendingReplay,
  } = compareProviderRevisions(
    row,
    owner,
    current,
    loaded,
    explicitlyObserved,
    observedLater,
  );
  const incomingFacts: RevisionFacts = {
    ...row.incoming.row,
    amount: moneyToMinor(-row.incoming.row.providerAmount),
  };
  const orderable =
    differentFacts &&
    current !== undefined &&
    row.incoming.identity?.kind === "provider" &&
    !identityConflict &&
    owner.reviewState === "ready";
  const accountWhileCurrent = (recordId: string | null) =>
    effectiveAccount(
      loaded,
      { ...owner, accountId },
      recordId,
      row.incoming.row,
    );
  const bookedAccount = orderable
    ? accountWhileCurrent(owner.currentObservationId)
    : undefined;
  // An account chosen on one observation is not read for the next, so the
  // head cannot leave it when that would book to another account.
  const keepsAccount = () =>
    accountWhileCurrent(owner.currentObservationId)?.id ===
    accountWhileCurrent(
      row.observation &&
        matchesStoredFacts(source, row.observation, row.incoming)
        ? row.observation.id
        : null,
    )?.id;
  // Only this reading of the description is new, not what Monarch said.
  const restated =
    !identityConflict &&
    current !== undefined &&
    restatesObservation(source, current, row.incoming);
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
        !restated &&
        rewordsDescription(source, incomingFacts, current, bookedAccount)));
  const harmless =
    orderable &&
    rewordsDescription(source, current, incomingFacts, bookedAccount);
  const reworded =
    harmless &&
    !settledReplay &&
    (row.observation === undefined || restated) &&
    owner.withdrawnAt === null &&
    observedLater &&
    // Only a description this payload gives can replace a stored one.
    Boolean(monarchPayloadDescriptions(source, row.incoming.row)?.preferred);
  const follows =
    differentFacts &&
    !settledReplay &&
    ((annotationsOnly && !statusRegression && observedLater) ||
      pendingToPosted ||
      reworded);
  const orderedRevision = follows && keepsAccount();
  const disputed =
    differentFacts &&
    !settledReplay &&
    !orderedRevision &&
    (follows ||
      (!annotationsOnly &&
        !stalePendingReplay &&
        // An unordered reading that books alike is not a question.
        !(restated && harmless))) &&
    owner.reviewState === "ready";
  return {
    identityConflict,
    stalePendingReplay,
    annotationsOnly,
    statusRegression,
    differentFacts,
    observedLater,
    keepsAccount,
    settledReplay,
    reworded,
    orderedRevision,
    disputed,
  };
}

function planHead(
  row: ChosenRow,
  loaded: SourceIntakeLoaded,
  explicitlyObserved: boolean,
): RowOutcome {
  const { observedAt, source, accounts, locked } = loaded;
  const ownerRef = ownerRefOf(row);
  const stored =
    row.owner ?? locked.find((owner) => owner.id === row.observation?.eventId);
  const replay = conflictingReplayOutcome(row, stored);
  if (replay) return replay;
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
  const {
    identityConflict,
    differentFacts,
    observedLater,
    keepsAccount,
    stalePendingReplay,
    annotationsOnly,
    statusRegression,
    settledReplay,
    reworded,
    orderedRevision,
    disputed,
  } = classifyHeadRevision(row, owner, accountId, loaded, explicitlyObserved);
  // Joining an earlier reading would lose the one that must now be chosen.
  const stands =
    (reworded || disputed) &&
    (!row.observation ||
      !matchesStoredFacts(source, row.observation, row.incoming))
      ? { ...row, observation: undefined }
      : row;
  const observation = observationRefOf(stands);
  const head: ObservationRef | null = !row.owner
    ? observation
    : orderedRevision ||
        (reexportedPosition(row.incoming.identity, owner) &&
          !differentFacts &&
          observedLater &&
          keepsAccount())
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
        : owner.withdrawnAt !== null &&
            explicitlyObserved &&
            observedAt > owner.withdrawnAt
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
    !observedLater ||
    stalePendingReplay ||
    (annotationsOnly && statusRegression && !orderedRevision) ||
    (settledReplay && owner.withdrawnAt === null)
      ? owner.lastObservedAt
      : observedAt;
  if (
    row.owner &&
    !semantic &&
    !accountFilled &&
    lastObservedAt.getTime() === owner.lastObservedAt.getTime()
  )
    return { row: stands, stored, reviewState, change: null };
  return {
    row: stands,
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
}

function planHeads(
  chosen: ChosenRow[],
  loaded: SourceIntakeLoaded,
  explicitlyObserved: boolean,
): RowOutcome[] {
  return chosen.map((row) => planHead(row, loaded, explicitlyObserved));
}

/** The provider events of this source a request confirms as removed. */
const withdrawalOwners = (
  confirmedWithdrawals: readonly string[],
  { source, locked }: SourceIntakeLoaded,
): Owner[] =>
  locked.filter(
    (owner) =>
      owner.source === source &&
      owner.identityKind === "provider" &&
      confirmedWithdrawals.includes(owner.providerIdentity!),
  );

/** Every event this request names whose stored review state is, or becomes, a hold. */
function planConflicts(
  outcomes: RowOutcome[],
  confirmedWithdrawals: readonly string[],
  loaded: SourceIntakeLoaded,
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
  for (const owner of withdrawalOwners(confirmedWithdrawals, loaded)) {
    if (owner.reviewState === "ready" || conflicts.has(owner.id)) continue;
    const head = loaded.retained.find(
      (row) => row.id === owner.currentObservationId,
    );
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
  loaded: SourceIntakeLoaded,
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
  const { retained, observedAt } = loaded;
  const withdrawals = withdrawalOwners(input.confirmedWithdrawals, loaded);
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
  const owners = withdrawals.filter((owner) => owner.withdrawnAt === null);
  if (owners.length && !input.import.observedAt)
    return {
      refusal:
        "Withdrawals require import.observedAt; a collection without a stated time cannot follow the retained occurrence.",
    };
  return { owners };
}

/** Intake changes evidence/head state only. Unknown revision order never changes accepted money. */
export function planSourceIntake(
  input: RecordSourceTransactionRecordsInput,
  rows: PreparedRow[],
  loaded: SourceIntakeLoaded,
): SourceIntakePlan {
  const { source, existingBatch, observedAt, members, byKey, locked } = loaded;
  const explicitlyObserved = input.import.observedAt !== undefined;
  const prepared = rows.map((row) => retainedSubmission(source, row, members));
  const rowOutcomes = planHeads(
    chooseRows(prepared, loaded),
    loaded,
    explicitlyObserved,
  );
  const chosen = rowOutcomes.map(({ row }) => row);
  const novel = rowOutcomes.filter(({ row }) => !row.observation);
  const revised = chosen.filter(
    (row) =>
      row.owner &&
      row.owner.currentObservationId &&
      row.observation?.id !== row.owner.currentObservationId,
  );
  const refreshed = rowOutcomes.filter(
    ({ row, change }) =>
      change &&
      row.owner &&
      row.observation?.id === row.owner.currentObservationId &&
      change.lastObservedAt > row.owner.lastObservedAt,
  );
  const conflicts = planConflicts(
    rowOutcomes,
    input.confirmedWithdrawals,
    loaded,
  );
  const completed = existingBatch?.completedAt != null;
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
    completed,
    revised: revised.length,
    refreshed: refreshed.length,
    withdrawn: 0,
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
      rows: novel.map(({ row, change }) => {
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
                  accountId: (
                    change ??
                    constraintViolation(
                      "A new occurrence requires a planned head.",
                    )
                  ).accountId,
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
            factFingerprint: incoming.factFingerprint,
            providerTransactionId: incoming.row.providerTransactionId ?? null,
            providerAccountId: incoming.row.providerAccountId ?? null,
            providerData: incoming.row.providerData ?? null,
            amount: moneyToMinor(-incoming.row.providerAmount),
            providerAmount: moneyToMinor(incoming.row.providerAmount),
          },
          aliases: {
            // Earlier imports could give a hold the same frozen facts and alias as its charge.
            externalId:
              row.owner &&
              loaded.retained.some(
                (saved) =>
                  saved.eventId === row.owner?.id &&
                  saved.factFingerprint === incoming.factFingerprint,
              )
                ? `${aliasSource.externalId}:${incoming.requestFingerprint}`
                : aliasSource.externalId,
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
  const memberships = chosen
    .filter((row) => !row.conflictingReplay)
    .map((row): PlannedMembership => ({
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
  const outcome = {
    batchCreated: !existingBatch,
    rowCountStored,
    completed,
    withdrawn: 0,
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
