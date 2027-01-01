import type { AiProvenance } from "@cubby/schemas/ai-evaluation";
import type { ActorContext } from "@cubby/schemas/context";
import type { EmailReclassifyOutcome } from "@cubby/schemas/email-actions";
import { emailCandidateSource } from "@cubby/schemas/email-candidates";
import type { EmailClassificationConflict } from "@cubby/schemas/email-observations";
import type { EmailClassificationPublicationEvidence } from "@cubby/schemas/email-observations";
import type { RunId } from "@cubby/schemas/identifiers";
import { ledgerPartyId } from "@cubby/schemas/identifiers";
import {
  MAILBOX_RESEARCH_VERSION,
  BROAD_MAIL_DEFERRED_REASON,
  mailboxClassification,
  mailboxClassificationStage,
  type MailboxClassification,
  type MailboxClassificationDecision,
} from "@cubby/schemas/mailbox-research";
import type { z } from "zod";

import {
  hasAcceptedEmailAssociation,
  isEmailLinked,
} from "~/domains/email/server/repo/email";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import {
  discardMailAttachmentUpload,
  discardMailContentUpload,
} from "~/domains/mail/server/repo/mail-attachment-uploads";
import {
  productionOrderMailContentStorage,
  type OrderMailContentStorage,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import { readRetainedMailIdentity } from "~/domains/mail/server/repo/retained-mail";
import { originalChecksum } from "~/domains/purchase-import/server/repo/gmail/checksum";
import { normalizeMessage } from "~/domains/purchase-import/server/repo/gmail/normalize";
import { captureGmailOriginal } from "~/domains/purchase-import/server/repo/gmail/original-capture";
import {
  GmailApiError,
  type GmailProvider,
  type GmailMessage,
  type GmailNormalizedMessage,
} from "~/domains/purchase-import/server/repo/gmail/types";
import {
  hasExcludedGmailLabel,
  isSentOrDraftGmailLabel,
} from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { readEmailMailKeys } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/domains/purchase-import/server/repo/mail-source-identity";
import {
  preparingAiInputs,
  preparingWithoutProviders,
  withAiInputs,
} from "~/server/ai/evaluation-inputs";
import {
  dependencyStamps,
  compiledRefreshManifest,
} from "~/server/ai/policy/refresh-manifest";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import {
  WorkDeferredError,
  WorkSupersededError,
} from "~/server/errors/work-errors";
import { isHistoryDeferredEmail } from "~/server/lib/mail-history";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";

import {
  deferClassificationRefresh,
  publishGmailEvidence,
  publishHistoryAcquisitionBatch,
  type HistoryAcquisitionBatchItem,
} from "../../repo/gmail/admitted-source";
import {
  productionOrderMailAttachmentStorage,
  type OrderMailAttachmentStorage,
} from "../../repo/gmail/attachment-storage";
import { gmailExecutionPolicy } from "../../repo/gmail/execution-policy";
import {
  hasStoredClassificationForChecksum,
  hasRetainedOrderMailContent,
  prepareRestoredOrderMailBody,
  readMemberClassification,
  restoreMissingOrderMailBody,
  restoreOrderMailContent,
} from "../../repo/gmail/ingest-state";
import { readBroadDiscoveryUnrelatedIds } from "../../repo/gmail/mailbox-message";
import {
  recordEmailClassificationObservation,
  recordEmailCandidateObservation,
  recordEmailRetrievalFailure,
  recordEmailClassificationApplication,
} from "../../repo/gmail/observations";
import {
  retainedAttachmentParts,
  clearUnrelatedOriginal,
  dateFromInternalDate,
  hasDiscoveryRemoval,
  readDiscoveryPublishedOriginal,
  readEmail,
  readExistingGmailMessageIds,
  readMailboxMessage,
  saveEmail,
  saveMailboxMetadata,
  markEmailRemoved,
  prepareOrderMailAttachment,
  prepareOrderMailContent,
  publishStagedOrderMailAttachment,
  type PreparedOrderMailAttachment,
  type PreparedOrderMailContent,
  reserveGmailAttachmentUploads,
  upsertOrderMail,
} from "../../repo/gmail/persistence";
import { queueSearchClassification } from "../../repo/gmail/reclassify-state";
import { readSenderHistory } from "../../repo/gmail/sender-history";
import { isGmailAuthorizationFailure } from "../../repo/gmail/tokens";
import {
  extractEmailCandidatePreview,
  type EmailCandidateChoice,
} from "./candidate-extraction";
import { isRetainedMoneyMail, mailRelevanceRule } from "./mail-relevance-rules";
import { interpretMailRelevance, type MailRelevance } from "./relevance";
import {
  gmailOriginalComplete,
  gmailHasDroppedBodyParts,
  routeGmailMessage,
  type MailTriage,
} from "./triage";
import type { GmailClassificationCall } from "./triage-model";
import { productionMailTriage, productionMailRelevance } from "./triage-model";
import {
  classifyUncertainMailFor,
  collectUncertainMail,
  classifyIsolatedGmail,
} from "./uncertain-mail";
import { isIsolatedClassificationException } from "./uncertain-mail-decision";

type GmailIngestOutcome = {
  saved: string[];
  orderMailIds: string[];
  deleted: string[];
  excluded: string[];
  unrelated: string[];
  /** An attempt left this Email unsettled; its holder Run keeps it. */
  unsettled: string[];
  /** Related or uncertain with no retained content: nothing can import it yet. */
  unretained: string[];
  /** Reclassify kept the current Relevance and recorded the rerun as history. */
  kept: { messageId: string; reason: ReclassifyKeptReason }[];
  /** Publication declined under the Email lock because the source changed, was removed, or is frozen. */
  declined: { messageId: string; reason: "removed" | "frozen" | "changed" }[];
  /** Reclassify reached the current Relevance again. */
  confirmed: string[];
  candidatePreviews: NonNullable<
    Awaited<ReturnType<typeof relatedEmailPreview>>
  >[];
};
type IngestInput = Parameters<typeof ingestGmailMessages>[2];
type MessageIdentity = Pick<IngestInput, "ledgerPartyId" | "mailboxId"> & {
  messageId: string;
};

/** `emailId` attributes model usage to the Email; a message with no row yet has none. */
const routingPorts = (
  db: Database,
  input: IngestInput,
  emailId: string | null,
  onCall: (call: GmailClassificationCall) => void,
) =>
  ({
    triage:
      input.triage ??
      (async (content) => {
        if (!input.runId)
          throw new Error("Gmail triage requires its discovery or search Run");
        return productionMailTriage(
          db,
          input.runId,
          onCall,
          undefined,
          emailId,
        )(content);
      }),
    relevance:
      input.relevance ??
      (async (request) => {
        if (!input.runId)
          throw new Error(
            "Gmail relevance interpretation requires its discovery or search Run",
          );
        return productionMailRelevance(
          db,
          input.runId,
          onCall,
          emailId,
        )(request);
      }),
  }) satisfies { triage: MailTriage; relevance: MailRelevance };

const retainOriginal = async (
  db: Database,
  identity: MessageIdentity,
  normalized: GmailNormalizedMessage,
  checksum: string,
  prepared: ReadonlyMap<string, PreparedOrderMailAttachment>,
  preparedContent: PreparedOrderMailContent | null,
  contentStorage: OrderMailContentStorage,
) => {
  const orderMailId = await upsertOrderMail(
    db,
    identity.ledgerPartyId,
    normalized.mail,
    checksum,
    preparedContent ?? undefined,
    contentStorage,
  );
  for (const attachment of normalized.attachments) {
    const publication = prepared.get(attachment.sourceKey);
    if (!publication) throw new Error("Attachment preparation is missing");
    await publishStagedOrderMailAttachment(db, {
      orderMailId,
      attachment,
      prepared: publication,
    });
  }
  return orderMailId;
};

async function unchangedClassification(
  db: Database,
  prior: Awaited<ReturnType<typeof readEmail>>,
  checksum: string,
): Promise<boolean> {
  if (
    !prior ||
    prior.classification === null ||
    prior.status === "excluded" ||
    prior.status === "deleted"
  )
    return false;
  const terminal =
    prior.classification !== "uncertain" &&
    (prior.status === "completed" ||
      prior.classificationStage === "resolution");
  if (!terminal && prior.classificationVersion !== MAILBOX_RESEARCH_VERSION)
    return false;
  return (
    prior.checksum === checksum ||
    hasStoredClassificationForChecksum(db, prior, checksum)
  );
}

// Uncertainty is research work when source content is available; absent bytes
// remain an explicit gap rather than an invented retained original.
const retainResearchOriginal = (
  classification: MailboxClassification,
  normalized: GmailNormalizedMessage,
  transientAttachments: ReadonlyMap<string, string>,
) =>
  classification === "related" ||
  (classification === "uncertain" &&
    Boolean(
      normalized.mail.bodyText?.trim() ||
      normalized.mail.bodyHtml?.trim() ||
      transientAttachments.size ||
      normalized.attachments.length,
    ));

/**
 * The classification and why: an unchanged message keeps its recorded verdict;
 * otherwise rules and the decision model decide. Import-authorized work can settle uncertainty.
 */
async function classifyMessage(
  prior: Awaited<ReturnType<typeof readEmail>>,
  route: () => Promise<MailboxClassificationDecision>,
  relevance: (() => ReturnType<typeof interpretMailRelevance>) | null,
): Promise<MailboxClassificationDecision> {
  const decision: MailboxClassificationDecision = prior
    ? {
        classification: mailboxClassification.parse(prior.classification),
        stage: mailboxClassificationStage.parse(
          prior.classificationStage ?? "rule",
        ),
        reason:
          prior.classificationReason ??
          "Unchanged since its last classification",
      }
    : await route();
  // Retained money mail is settled by rule; a relevance model would discard it.
  if (
    decision.classification !== "uncertain" ||
    !relevance ||
    isRetainedMoneyMail(decision)
  )
    return decision;
  const settled = await relevance();
  if (!settled) return decision;
  return {
    classification: settled.classification,
    stage: "model",
    reason:
      settled.reason ??
      `The relevance model classified the message ${settled.classification}`,
  };
}

function classificationCallFor(
  stage: MailboxClassificationDecision["stage"],
  triage: GmailClassificationCall | null,
  relevance: GmailClassificationCall | null,
) {
  return stage === "decision" ? triage : stage === "model" ? relevance : null;
}

type PriorMessage = Awaited<ReturnType<typeof readEmail>>;
export async function isHistoryClassificationAvailable(
  db: Database,
  current: NonNullable<PriorMessage>,
) {
  return (
    (!isHistoryDeferredEmail(current) ||
      Boolean((await readMailImportSettings(db)).historyEnabledAt)) &&
    !current.deletedAt &&
    current.status !== "deleted" &&
    current.status !== "excluded" &&
    current.status !== "researching" &&
    current.classificationStage !== "resolution" &&
    current.classificationVersion !== HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION &&
    (!current.classification || current.classification === "uncertain") &&
    !(await readMemberClassification(db, current.id)) &&
    !(await hasAcceptedEmailAssociation(db, current))
  );
}
/** Accepted Purchases outrank the member's review; both are protected evidence. */
async function classificationConflict(
  db: Database,
  identity: MessageIdentity,
  prior: NonNullable<PriorMessage>,
  checksum: string,
  decision: MailboxClassificationDecision,
  acceptedOnly: boolean,
): Promise<EmailClassificationConflict | null> {
  if (
    decision.classification === "unrelated" &&
    (await hasAcceptedEmailAssociation(db, identity))
  )
    return { kind: "accepted_unrelated" };
  if (
    acceptedOnly ||
    decision.stage === "resolution" ||
    prior.checksum !== checksum
  )
    return null;
  const memberClassification = await readMemberClassification(db, prior.id);
  return memberClassification &&
    memberClassification !== decision.classification
    ? { kind: "member_review", memberClassification }
    : null;
}

async function observeClassification(
  db: Database,
  input: IngestInput,
  identity: MessageIdentity,
  prior: PriorMessage,
  checksum: string,
  decision: MailboxClassificationDecision,
  unchanged: boolean,
  call: GmailClassificationCall | null,
  calls: (GmailClassificationCall | null)[] = [],
  publicationEvidence?: EmailClassificationPublicationEvidence,
) {
  if (!prior) return;
  // A reused verdict records nothing new unless it now contradicts a Purchase.
  const conflict = await classificationConflict(
    db,
    identity,
    prior,
    checksum,
    decision,
    unchanged,
  );
  if (unchanged && !conflict) return;
  const manifest = await compiledRefreshManifest();
  const dependencies = dependencyStamps(manifest, [
    ...(input.refreshDependencies ?? []).map((stamp) => stamp.feature),
    ...calls.flatMap((entry) => (entry?.operation ? [entry.operation] : [])),
  ]);
  for (const stamp of dependencies) {
    const actual = calls.find((entry) => entry?.operation === stamp.feature);
    if (actual?.promptVersion) stamp.promptVersion = actual.promptVersion;
  }
  return recordEmailClassificationObservation(
    db,
    {
      emailId: prior.id,
      runId: input.runId ?? null,
      checksum,
      classification: decision.classification,
      stage: decision.stage,
      reason: decision.reason,
      classificationVersion: MAILBOX_RESEARCH_VERSION,
      model: call?.model ?? null,
      promptVersion: call?.promptVersion ?? null,
      operation: call?.operation ?? null,
      conflict,
      provenance: {
        dependencies,
        inputFingerprint: checksum,
        optionFingerprint: "",
        model: call?.model ?? null,
      },
    },
    undefined,
    publicationEvidence,
    prior,
  );
}

type ReclassifyKeptReason = Extract<
  EmailReclassifyOutcome,
  "awaiting_acceptance" | "resolution_kept"
>;
async function hasRetainedContent(
  db: Database,
  email: NonNullable<PriorMessage>,
) {
  if (!email.orderMailId || email.contentClearedAt) return false;
  return hasRetainedOrderMailContent(db, email.orderMailId);
}

/**
 * Reclassify replaces Relevance only when the member keeps what they have: an
 * independent review stands (a resolution is kept before any model call in
 * `acquireEligible`), and an imported Email waits for member acceptance.
 * Unaccepted retained negatives settle automatically through the protected
 * original-disposal writer. A confirming rerun of an
 * Email whose content is gone publishes normally so the refetched original is
 * retained again. `null` publishes normally.
 */
async function reclassifyPublication(
  db: Database,
  current: NonNullable<PriorMessage>,
  checksum: string,
  decision: MailboxClassificationDecision,
  retain: boolean,
): Promise<GmailAcquisitionOutcome | null> {
  if (
    current.checksum === checksum &&
    current.classification !== decision.classification
  ) {
    const reviewClassification = await readMemberClassification(db, current.id);
    if (
      reviewClassification &&
      reviewClassification !== decision.classification
    )
      return { kind: "kept", reason: "resolution_kept" };
  }
  const imported =
    current.classification !== "unrelated" &&
    (current.status === "completed" || current.status === "researching");
  if (decision.classification === current.classification) {
    if (retain && !imported && !(await hasRetainedContent(db, current)))
      return null;
    return { kind: "confirmed" };
  }
  if (imported) return { kind: "kept", reason: "awaiting_acceptance" };
  // An unreadable refetch is not a negative verdict and cannot discard the
  // earlier usable original. Only definite unrelated decisions dispose it.
  if (
    !retain &&
    decision.classification !== "unrelated" &&
    (await hasRetainedContent(db, current))
  )
    return { kind: "kept", reason: "awaiting_acceptance" };
  return null;
}
async function protectOriginalOutcome(
  db: Database,
  identity: MessageIdentity,
  original: { orderMailId: string; checksum: string },
  prior: PriorMessage,
): Promise<
  { kind: "skipped" | "unsettled" } | { kind: "saved"; orderMailId: string }
> {
  const status =
    prior?.status === "completed" || prior?.status === "unsettled"
      ? prior.status
      : "pending";
  await saveEmail(db, {
    ...identity,
    ...original,
    classification: "related",
    classificationStage: prior?.classificationStage
      ? mailboxClassificationStage.parse(prior.classificationStage)
      : undefined,
    classificationReason:
      prior?.classificationReason ??
      "Accepted source association protects original content",
    status,
  });
  if (status === "completed") return { kind: "skipped" };
  if (status === "unsettled") return { kind: "unsettled" };
  return { kind: "saved", orderMailId: original.orderMailId };
}
async function fetchObservedMessage(
  db: Database,
  provider: GmailProvider,
  identity: MessageIdentity,
  runId?: RunId,
) {
  try {
    return {
      message: await provider.getMessage(identity.messageId),
      missing: null,
    };
  } catch (error) {
    if (
      isGmailAuthorizationFailure(error) ||
      error instanceof WorkDeferredError ||
      error instanceof WorkSupersededError
    )
      throw error;
    // A first 404 must mint its diagnostic owner inside fenced publication.
    // Creating it before the optimistic check would invalidate our own snapshot.
    if (error instanceof GmailApiError && error.status === 404)
      return { message: null, missing: error };
    await recordEmailRetrievalFailure(db, {
      ...identity,
      runId,
      httpStatus: error instanceof GmailApiError ? error.status : null,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function stageGmailAttachments(
  db: Database,
  provider: GmailProvider,
  identity: MessageIdentity,
  normalized: GmailNormalizedMessage,
  orderMailId: string | null,
  checksum: string,
  transientAttachments: Map<string, string>,
  storage: OrderMailAttachmentStorage,
  contentStorage: OrderMailContentStorage,
) {
  const [retained] = orderMailId
    ? await readRetainedMailIdentity(db, {
        ledgerPartyIds: [ledgerPartyId.parse(identity.ledgerPartyId)],
        mailboxId: identity.mailboxId,
        messageId: identity.messageId,
        orderMailIds: [orderMailId],
      })
    : [];
  // A refreshed original owns separate attachments even when part labels match.
  if (retained?.rawChecksum !== checksum) orderMailId = null;
  const preparedContent = await prepareOrderMailContent(db, {
    ledgerPartyId: identity.ledgerPartyId,
    mail: normalized.mail,
    originalChecksum: checksum,
    existingOrderMailId: orderMailId,
    storage: contentStorage,
  });
  const contentKey =
    preparedContent.kind === "uploaded" ? preparedContent.key : null;
  let keys: ReadonlyMap<string, string> = new Map();
  try {
    const retainedParts = await retainedAttachmentParts(
      db,
      orderMailId,
      normalized.attachments,
    );
    for (const attachment of normalized.attachments) {
      if (retainedParts.has(attachment.sourceKey)) continue;
      const inline =
        attachment.dataBase64Url ??
        transientAttachments.get(attachment.sourceKey);
      const payload = inline
        ? { data: inline, size: attachment.size }
        : attachment.attachmentId
          ? await provider.getAttachment(
              identity.messageId,
              attachment.attachmentId,
            )
          : {};
      if (payload.data)
        transientAttachments.set(attachment.sourceKey, payload.data);
    }
    keys = await reserveGmailAttachmentUploads(db, {
      orderMailId,
      attachments: normalized.attachments,
      payloads: transientAttachments,
      retainedParts,
    });
    const prepared = new Map<string, PreparedOrderMailAttachment>();
    for (const attachment of normalized.attachments)
      prepared.set(
        attachment.sourceKey,
        retainedParts.has(attachment.sourceKey)
          ? { kind: "retained" }
          : await prepareOrderMailAttachment(db, {
              attachment,
              payload:
                attachment.dataBase64Url ??
                transientAttachments.get(attachment.sourceKey),
              uploadKey: keys.get(attachment.sourceKey),
              storage,
            }),
      );
    return {
      prepared,
      preparedContent,
      keys: new Set(keys.values()),
      contentKey,
    };
  } catch (error) {
    const failures = await discardPreparedGmailKeys(
      db,
      new Set(keys.values()),
      storage,
      contentKey,
      contentStorage,
    );
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Gmail Original preparation and cleanup failed",
        { cause: error },
      );
    throw error;
  }
}

function recordUnsavedOutcome(
  outcome: GmailIngestOutcome,
  messageId: string,
  result: Exclude<
    GmailAcquisitionOutcome,
    { kind: "saved" | "restored" | "replayed_save" }
  >,
) {
  if (result.kind === "kept")
    outcome.kept.push({ messageId, reason: result.reason });
  else if (result.kind === "declined")
    outcome.declined.push({ messageId, reason: result.reason });
  else if (result.kind !== "skipped") outcome[result.kind].push(messageId);
}

type GmailAcquisitionOutcome =
  | {
      kind: "saved";
      orderMailId: string;
      checksum?: string;
      classification?: MailboxClassification;
      /** The isolated classifier decided it, so no candidate preview runs. */
      isolated?: true;
    }
  | { kind: "restored"; orderMailId: string }
  | { kind: "replayed_save"; orderMailId: string }
  | { kind: "kept"; reason: ReclassifyKeptReason }
  | { kind: "declined"; reason: "removed" | "frozen" | "changed" }
  | {
      kind: "unrelated" | "unsettled" | "unretained" | "skipped" | "confirmed";
    };

async function publishOrDecline(
  db: Database,
  publication: Parameters<typeof publishGmailEvidence>[1],
  publish: Parameters<typeof publishGmailEvidence<GmailAcquisitionOutcome>>[2],
): Promise<GmailAcquisitionOutcome> {
  let declinedReason: "removed" | "frozen" | "changed" | null = null;
  const published = await publishGmailEvidence<GmailAcquisitionOutcome>(
    db,
    {
      ...publication,
      onDecline: (reason) => {
        declinedReason = reason;
      },
    },
    publish,
  );
  return (
    published ??
    (declinedReason
      ? { kind: "declined", reason: declinedReason }
      : { kind: "skipped" })
  );
}

async function discardPreparedGmailKeys(
  db: Database,
  keys: ReadonlySet<string>,
  storage: OrderMailAttachmentStorage,
  contentKey: string | null = null,
  contentStorage: OrderMailContentStorage = productionOrderMailContentStorage,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  // Each deletion retains its reservation lock; roots may share one physical connection.
  for (const key of keys) {
    try {
      await discardMailAttachmentUpload(db, key, storage);
    } catch (error) {
      failures.push(error);
    }
  }
  if (contentKey) {
    try {
      await discardMailContentUpload(db, contentKey, contentStorage);
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

function unchangedRetainedOutcome(
  prior: PriorMessage,
): GmailAcquisitionOutcome | null {
  if (prior?.status === "completed") return { kind: "skipped" };
  if (!prior?.orderMailId) return null;
  return prior.status === "researching"
    ? { kind: "saved", orderMailId: prior.orderMailId }
    : null;
}

/**
 * A member's search retains only new matches as `uncertain`; an Email whose
 * Relevance is already decided keeps its classification, stage and retained
 * content even when its version or checksum is stale. Removed Email, or an
 * uncertain match whose content was disposed, is new again.
 */
function memberSearchOwnership(
  input: IngestInput,
  prior: PriorMessage,
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
) {
  const keep = Boolean(
    input.searchActor &&
    prior?.classification &&
    prior.status !== "excluded" &&
    prior.status !== "deleted" &&
    !(prior.classification === "uncertain" && prior.contentClearedAt),
  );
  return {
    // A decided Email keeps its policy and search ownership: marking it a
    // member-search match would let search expiry dispose its retained content.
    executionPolicy: (keep && prior?.executionPolicy) || executionPolicy,
    memberSearch: keep
      ? prior?.searchOrigin === "member_search" &&
        prior.searchExpiresAt !== null
      : Boolean(input.searchActor),
    replay: keep
      ? (unchangedRetainedOutcome(prior) ?? { kind: "skipped" as const })
      : null,
  };
}

async function missingSearchBody(
  db: Database,
  input: IngestInput,
  prior: PriorMessage,
) {
  if (
    !input.searchActor ||
    !prior?.orderMailId ||
    prior.status === "deleted" ||
    prior.status === "excluded" ||
    (prior.classification !== "related" && prior.classification !== "uncertain")
  )
    return null;
  const [retained] = await readRetainedMailIdentity(db, {
    ledgerPartyIds: [prior.ledgerPartyId],
    orderMailIds: [prior.orderMailId],
  });
  return retained?.rawChecksum === prior.checksum && !retained.hasRetainedBody
    ? retained
    : null;
}

async function restoreSearchedOriginal(
  db: Database,
  input: IngestInput,
  prior: PriorMessage,
  identity: MessageIdentity,
  message: GmailMessage,
  normalized: GmailNormalizedMessage,
  checksum: string,
  contentStorage: OrderMailContentStorage,
  serialize: ReturnType<typeof serializeGmailPublication>,
): Promise<GmailAcquisitionOutcome | null> {
  if (
    !prior ||
    prior.checksum !== checksum ||
    !gmailOriginalComplete(message, normalized) ||
    !(normalized.mail.bodyText?.trim() || normalized.mail.bodyHtml?.trim())
  )
    return null;
  const retained = await missingSearchBody(db, input, prior);
  if (!retained) return null;

  const staged = await prepareRestoredOrderMailBody(db, {
    orderMailId: retained.id,
    checksum,
    bodyText: normalized.mail.bodyText,
    bodyHtml: normalized.mail.bodyHtml,
    storage: contentStorage,
  });
  if (!staged) return null;

  try {
    return await serialize(() =>
      publishGmailEvidence(
        db,
        {
          ...identity,
          executionPolicy: "classification_only",
          expected: prior,
          restoreOriginalChecksum: checksum,
          recordHandlingReceipt: false,
          beforeLocks: input.selectedSearch?.assertCurrent,
        },
        async (tx) => {
          const orderMailId = await restoreMissingOrderMailBody(tx, {
            emailId: prior.id,
            orderMailId: retained.id,
            checksum,
            staged,
            storage: contentStorage,
          });
          return orderMailId
            ? { kind: "restored" as const, orderMailId }
            : { kind: "skipped" as const };
        },
      ),
    );
  } finally {
    await discardMailContentUpload(db, staged.key, contentStorage).catch(
      () => undefined,
    );
  }
}

function isolateClassificationFor(
  db: Database,
  input: IngestInput,
  previous: PriorMessage,
  isolated: ReturnType<typeof collectUncertainMail>["classify"] | undefined,
) {
  if (previous?.classification && previous.classification !== "uncertain")
    return undefined;
  if (
    !input.reclassify ||
    !input.runId ||
    input.triage ||
    input.relevance ||
    (!input.historyFallback &&
      (previous?.classification !== "uncertain" ||
        !isIsolatedClassificationException(previous.classificationReason)))
  )
    return isolated;
  const retry = classifyUncertainMailFor(db, { runId: input.runId });
  return async (ref: { messageId: string; checksum: string }) => {
    const [result] = await retry(input, [ref]);
    if (!result)
      throw new Error("The classification retry omitted its original");
    return result.decision;
  };
}

/**
 * Settles a saved carrier notice deterministically; every other related Email
 * waits for its Mail import Run. Related mail also registers tracking pages.
 */
async function settleSavedMail(
  db: Database,
  input: IngestInput,
  result: Extract<GmailAcquisitionOutcome, { kind: "saved" }>,
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
  serialize: ReturnType<typeof serializeGmailPublication>,
  reconcilePublishedEmail: () => Promise<void>,
): Promise<boolean> {
  if (executionPolicy !== "import") return false;
  const { checksum, orderMailId } = result;
  const { runId, settleCarrierNotice: settle } = input;
  const owner = ledgerPartyId.parse(input.ledgerPartyId);
  const related = result.classification === "related";
  const settled =
    related && checksum && runId && settle
      ? await serialize(async () => {
          await reconcilePublishedEmail();
          return settle(db, {
            runId,
            ledgerPartyId: owner,
            orderMailId,
            checksum,
          });
        })
      : false;
  if (related && input.registerTrackingLinks)
    await input.registerTrackingLinks(db, {
      ledgerPartyId: owner,
      orderMailId,
    });
  return settled;
}

function serializeGmailPublication() {
  let settled = Promise.resolve();
  return <Value>(publish: () => Promise<Value>) => {
    const result = settled.then(publish);
    settled = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

type GmailAcquisitionOriginal = {
  message: GmailMessage;
  identity: MessageIdentity;
  normalized: GmailNormalizedMessage;
  checksum: string;
  prior: PriorMessage;
};

async function classifyAcquiredOriginal(
  db: Database,
  provider: GmailProvider,
  input: IngestInput,
  { message, identity, normalized, checksum, prior }: GmailAcquisitionOriginal,
  session: IngestInput["sessionClassification"],
  unchanged: boolean,
  isolated?: ReturnType<typeof collectUncertainMail>["classify"],
) {
  let triageCall: GmailClassificationCall | null = null;
  let relevanceCall: GmailClassificationCall | null = null;
  const classifyOriginal = isolateClassificationFor(db, input, prior, isolated);
  const ports = routingPorts(db, input, prior?.id ?? null, (call) => {
    if (call.operation === "mailbox-triage") triageCall = call;
    else if (call.operation === "mailbox-relevance") relevanceCall = call;
  });
  const transientAttachments = new Map<string, string>();
  const routed =
    !unchanged && !input.reclassify && !input.refreshStage && !input.searchActor
      ? await input.classifyUncertain?.({
          ledgerPartyId: input.ledgerPartyId,
          mailboxId: input.mailboxId,
          checksum,
          message,
          normalized,
        })
      : null;
  const deferred =
    input.historyAcquisition && !input.triage && !input.relevance;
  const classify = () =>
    withAiInputs(
      preparingAiInputs(),
      () =>
        classifyMessage(
          (unchanged && !isHistoryDeferredEmail(prior)) ||
            (input.refreshStage === "mailbox-relevance" &&
              prior?.checksum === checksum)
            ? prior
            : null,
          input.searchActor
            ? async () => ({
                classification: "uncertain",
                stage: "rule",
                reason: "Awaiting classification",
              })
            : routed
              ? async () => routed
              : classifyOriginal
                ? () =>
                    classifyIsolatedGmail(
                      message,
                      normalized,
                      { messageId: identity.messageId, checksum },
                      classifyOriginal,
                    )
                : async () =>
                    (
                      await routeGmailMessage(
                        message,
                        normalized,
                        ports.triage,
                        undefined,
                        (sender) =>
                          readSenderHistory(db, {
                            ledgerPartyId: input.ledgerPartyId,
                            ...sender,
                          }),
                      )
                    ).decision,
          input.searchActor ||
            routed ||
            classifyOriginal ||
            (unchanged &&
              !input.refreshStage &&
              prior?.classificationStage === "model")
            ? null
            : () =>
                interpretMailRelevance(
                  provider,
                  normalized,
                  ports.relevance,
                  gmailOriginalComplete(message, normalized) &&
                    !gmailHasDroppedBodyParts(message),
                  (sourceKey, encoded) =>
                    transientAttachments.set(sourceKey, encoded),
                ),
        ),
      { providerFree: preparingWithoutProviders() },
    );
  const acquisitionRule =
    deferred && !prior
      ? mailRelevanceRule(
          normalized.mail,
          gmailOriginalComplete(message, normalized) &&
            !gmailHasDroppedBodyParts(message) &&
            normalized.attachments.length === 0,
        )
      : null;
  const pending = deferred
    ? ({
        classification: acquisitionRule?.classification ?? "uncertain",
        stage: "rule",
        reason: acquisitionRule?.reason ?? BROAD_MAIL_DEFERRED_REASON,
      } as const)
    : null;
  const selected = session?.decision ?? pending;
  const classification = selected
    ? { result: selected, inputs: [] }
    : await classify();
  return {
    classification,
    deferred,
    transientAttachments,
    triageCall,
    relevanceCall,
    isolated: Boolean(classifyOriginal),
  };
}

async function publishAcquiredOriginal(
  db: Database,
  provider: GmailProvider,
  input: IngestInput,
  { message, identity, normalized, checksum, prior }: GmailAcquisitionOriginal,
  {
    session,
    unchanged,
    publication,
    metadata,
    storage,
    contentStorage,
    serialize,
    onPublishedEmailId,
    classified,
  }: {
    session: IngestInput["sessionClassification"];
    unchanged: boolean;
    publication: Parameters<typeof publishGmailEvidence>[1];
    metadata: Parameters<typeof saveMailboxMetadata>[1];
    storage: OrderMailAttachmentStorage;
    contentStorage: OrderMailContentStorage;
    serialize: ReturnType<typeof serializeGmailPublication>;
    onPublishedEmailId: (emailId: string) => void;
    classified: Awaited<ReturnType<typeof classifyAcquiredOriginal>>;
  },
): Promise<GmailAcquisitionOutcome> {
  const {
    classification,
    deferred,
    transientAttachments,
    triageCall,
    relevanceCall,
    isolated,
  } = classified;
  const decision = classification.result;
  // History acquisition needs only the identity. A session reads its exact
  // original on demand and retains it when it establishes relevance.
  const retain =
    !deferred &&
    retainResearchOriginal(
      decision.classification,
      normalized,
      transientAttachments,
    );
  const staged = retain
    ? await stageGmailAttachments(
        db,
        provider,
        identity,
        normalized,
        prior?.orderMailId ?? null,
        checksum,
        transientAttachments,
        storage,
        contentStorage,
      )
    : {
        prepared: new Map<string, PreparedOrderMailAttachment>(),
        preparedContent: null,
        keys: new Set<string>(),
        contentKey: null,
      };
  let outcome:
    | { kind: "success"; value: GmailAcquisitionOutcome }
    | { kind: "failed"; error: unknown };
  try {
    const originalCapture = await captureGmailOriginal({
      ledgerPartyId: ledgerPartyId.parse(input.ledgerPartyId),
      mailboxId: identity.mailboxId,
      messageId: identity.messageId,
      message,
      attachmentPayloads: new Map(
        normalized.attachments.flatMap((attachment) => {
          const bytes = transientAttachments.get(attachment.sourceKey);
          return attachment.attachmentId && bytes !== undefined
            ? [[attachment.attachmentId, bytes]]
            : [];
        }),
      ),
    });

    const publishCurrent = () =>
      publishOrDecline(
        db,
        { ...publication, acquiredOriginalChecksum: checksum },
        async (tx, current, { recordObservation, recordEmail }) => {
          if (
            input.historyFallback &&
            (!current || !(await isHistoryClassificationAvailable(tx, current)))
          )
            return { kind: "skipped" };
          if (session) {
            if (!current)
              throw createAppError(
                "EMAIL_NOT_FOUND",
                "The assigned Email no longer exists.",
              );
            await session.publish(tx, current);
          }
          const savedMetadata = await saveMailboxMetadata(tx, metadata);
          recordEmail(savedMetadata);
          onPublishedEmailId(savedMetadata.id);
          const observation = input.searchActor
            ? null
            : await observeClassification(
                tx,
                session ? { ...input, runId: session.runId } : input,
                identity,
                savedMetadata,
                checksum,
                decision,
                unchanged,
                classificationCallFor(
                  decision.stage,
                  triageCall,
                  relevanceCall,
                ),
                [triageCall, relevanceCall],
                {
                  originalCapture,
                  ...(classification.inputs.length > 0 && {
                    logicalInputCapture: {
                      version: "gmail-logical-inputs-v1",
                      inputs: classification.inputs,
                    },
                  }),
                },
              );
          recordObservation(observation ?? null);
          const reclassified =
            input.reclassify && !input.historyFallback && current
              ? await reclassifyPublication(
                  tx,
                  current,
                  checksum,
                  decision,
                  retain,
                )
              : null;
          if (reclassified) {
            if (observation && reclassified.kind === "confirmed")
              await recordEmailClassificationApplication(tx, observation.id);
            return reclassified;
          }
          const recorded = {
            classificationStage: input.searchActor ? undefined : decision.stage,
            classificationReason: decision.reason,
          };
          if (!retain) {
            const protectedOriginal =
              session || deferred || input.historyFallback
                ? null
                : await clearUnrelatedOriginal(
                    tx,
                    identity,
                    storage,
                    contentStorage,
                  );
            if (protectedOriginal)
              return protectOriginalOutcome(
                tx,
                identity,
                protectedOriginal,
                current,
              );
            recordEmail(
              await saveEmail(tx, {
                ...identity,
                ...recorded,
                checksum,
                classification: decision.classification,
                // Without retained bytes nothing can import it; pending with no
                // retained content is never admitted (`importPendingEmails`).
                status:
                  decision.classification === "unrelated"
                    ? "completed"
                    : "pending",
              }),
            );
            if (observation)
              await recordEmailClassificationApplication(tx, observation.id);
            return {
              kind:
                decision.classification === "unrelated"
                  ? "unrelated"
                  : "unretained",
            };
          }
          // Routing and retained bytes publish together; failed uploads leave the prior source intact.
          const orderMailId = await retainOriginal(
            tx,
            identity,
            normalized,
            checksum,
            staged.prepared,
            staged.preparedContent,
            contentStorage,
          );
          const saved = await saveEmail(tx, {
            ...identity,
            ...recorded,
            checksum,
            classification: decision.classification,
            status: "pending",
            orderMailId,
          });
          recordEmail(saved);
          await restoreOrderMailContent(tx, orderMailId);
          // Exact-linking keys come from the retained content, as a claim reads it.
          await readEmailMailKeys(tx, {
            id: orderMailId,
            subject: saved.subject,
            rawChecksum: checksum,
            content: {
              snippet: normalized.mail.snippet,
              bodyText: normalized.mail.bodyText,
              bodyHtml: normalized.mail.bodyHtml,
              headers: normalized.mail.headers,
            },
          });
          if (input.searchActor) {
            const classifier = await queueSearchClassification(
              tx,
              input.searchActor,
              saved,
            );
            recordEmail(
              await saveEmail(tx, {
                ...identity,
                checksum,
                classification: "uncertain",
                status: "pending",
                orderMailId,
                classificationReason: `Awaiting classification in ${classifier.shortcode}`,
              }),
            );
          }
          if (observation)
            await recordEmailClassificationApplication(tx, observation.id);
          if (
            decision.classification === "related" &&
            (session || input.reclassify)
          )
            await publishBackgroundTasks(tx, [
              {
                kind: "maintenance.purchase-discovery",
                wake: "mail",
                requestedAt: new Date().toISOString(),
              },
            ]);
          return {
            kind: "saved",
            orderMailId,
            checksum,
            classification: decision.classification,
            ...(isolated && { isolated: true as const }),
          };
        },
      );
    outcome = { kind: "success", value: await serialize(publishCurrent) };
  } catch (error) {
    outcome = { kind: "failed", error };
  }
  const failures = await discardPreparedGmailKeys(
    db,
    staged.keys,
    storage,
    staged.contentKey,
    contentStorage,
  );
  if (failures.length) {
    const errors =
      outcome.kind === "failed" ? [outcome.error, ...failures] : failures;
    throw new AggregateError(errors, "Gmail attachment cleanup failed", {
      cause: outcome.kind === "failed" ? outcome.error : failures[0],
    });
  }
  if (outcome.kind === "failed") throw outcome.error;
  return outcome.value;
}

async function acquireEligible(
  db: Database,
  provider: GmailProvider,
  input: IngestInput,
  { message, identity, normalized, checksum, prior }: GmailAcquisitionOriginal,
  storage: OrderMailAttachmentStorage,
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
  serialize: ReturnType<typeof serializeGmailPublication>,
  onPublishedEmailId: (emailId: string) => void,
  isolated?: ReturnType<typeof collectUncertainMail>["classify"],
): Promise<GmailAcquisitionOutcome> {
  const session = input.sessionClassification;
  if (
    session &&
    (!prior ||
      session.checksum !== checksum ||
      (prior.checksum !== null && prior.checksum !== checksum))
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "The assigned Gmail original changed. Read it again before classifying.",
    );
  if (
    input.historyFallback &&
    (!prior ||
      prior.checksum !== checksum ||
      !(await isHistoryClassificationAvailable(db, prior)))
  )
    return { kind: "skipped" };
  const contentStorage =
    input.contentStorage ?? productionOrderMailContentStorage;
  const restored = session
    ? null
    : await restoreSearchedOriginal(
        db,
        input,
        prior,
        identity,
        message,
        normalized,
        checksum,
        contentStorage,
        serialize,
      );
  if (restored) return restored;
  if (
    (!session &&
      (await deferClassificationRefresh(db, executionPolicy, prior))) ||
    prior?.classificationVersion === HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION
  ) {
    if (session) return { kind: "skipped" };
    return serialize(() =>
      publishOrDecline(
        db,
        {
          ...identity,
          runId: input.runId,
          executionPolicy,
          expected: prior,
        },
        async () => {
          throw new Error("Email eligibility changed; retrying");
        },
      ),
    );
  }
  const unchanged =
    !session &&
    !input.reclassify &&
    (await unchangedClassification(db, prior, checksum));
  const search = memberSearchOwnership(input, prior, executionPolicy);
  const publication: Parameters<typeof publishGmailEvidence>[1] = {
    ...identity,
    runId: session?.runId ?? input.runId,
    executionPolicy,
    expected: prior,
    ...(session && { sessionClassification: true as const }),
    observationId: null,
    beforeLocks: input.selectedSearch?.assertCurrent,
  };
  const metadata = {
    ledgerPartyId: input.ledgerPartyId,
    mail: normalized.mail,
    checksum,
    executionPolicy:
      session || input.historyFallback
        ? (prior?.executionPolicy ?? search.executionPolicy)
        : search.executionPolicy,
    memberSearch: search.memberSearch,
  };
  const replay =
    search.replay ?? (unchanged ? unchangedRetainedOutcome(prior) : null);
  if (replay)
    return serialize(() =>
      publishOrDecline(db, publication, async (tx) => {
        await saveMailboxMetadata(tx, metadata);
        if (
          input.searchActor &&
          prior?.classification === "uncertain" &&
          (prior.classificationStage === "rule" ||
            prior.classificationStage === null)
        )
          await queueSearchClassification(tx, input.searchActor, prior);
        return replay;
      }),
    );
  // Reclassify cannot change the Relevance of a held Email, so it is kept
  // without asking either model: a member's resolution discards any answer
  // (`reclassifyPublication`), and an unchanged related import with retained
  // content and an accepted Purchase source or link waits for member
  // acceptance whatever the answer.
  const held =
    input.reclassify && !input.searchActor && prior
      ? prior.classificationStage === "resolution"
        ? "resolution_kept"
        : prior.classification === "related" &&
            (prior.status === "completed" || prior.status === "researching") &&
            prior.checksum === checksum &&
            (await hasRetainedContent(db, prior)) &&
            (await isEmailLinked(db, prior.id))
          ? "awaiting_acceptance"
          : null
      : null;
  if (held)
    return serialize(() =>
      publishOrDecline(db, publication, async (tx) => {
        await saveMailboxMetadata(tx, metadata);
        return { kind: "kept", reason: held };
      }),
    );
  const original = { message, identity, normalized, checksum, prior };
  const classified = await classifyAcquiredOriginal(
    db,
    provider,
    input,
    original,
    session,
    unchanged,
    isolated,
  );
  if (
    !session &&
    (await deferClassificationRefresh(
      db,
      executionPolicy,
      await readEmail(db, identity),
    ))
  ) {
    await serialize(() =>
      publishGmailEvidence(db, publication, async () => {
        throw new Error("Email eligibility changed; retrying");
      }),
    );
    return { kind: "skipped" };
  }
  return publishAcquiredOriginal(db, provider, input, original, {
    session,
    unchanged,
    publication,
    metadata,
    storage,
    contentStorage,
    serialize,
    onPublishedEmailId,
    classified,
  });
}

/** The applied decision can precede reconciliation and outlive its delivery. */
async function reuseDiscoveryOutcome(
  db: Database,
  input: IngestInput,
  identity: MessageIdentity,
  checksum: string,
  result: GmailAcquisitionOutcome,
): Promise<GmailAcquisitionOutcome> {
  if (
    !input.discoveryBatch ||
    !input.runId ||
    (result.kind !== "skipped" &&
      !(result.kind === "declined" && result.reason === "changed"))
  )
    return result;
  const sibling = await readDiscoveryPublishedOriginal(db, {
    ...identity,
    runId: input.runId,
    checksum,
  });
  if (!sibling) return result;
  return sibling.orderMailId
    ? { kind: "replayed_save", orderMailId: sibling.orderMailId }
    : { kind: "unrelated" };
}

async function publishRemovedMessage(
  db: Database,
  input: IngestInput,
  identity: MessageIdentity,
  prior: PriorMessage,
  fetched: Awaited<ReturnType<typeof fetchObservedMessage>>,
  removed: "deleted" | "excluded",
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
  serialize: ReturnType<typeof serializeGmailPublication>,
  outcome: GmailIngestOutcome,
) {
  const { messageId } = identity;
  const { message } = fetched;
  const excludedBeforeDiscovery =
    !prior && isSentOrDraftGmailLabel(message?.labelIds);
  const ignoreRemoval =
    input.sessionClassification ||
    input.historyAcquisition ||
    input.historyFallback;
  if (ignoreRemoval || excludedBeforeDiscovery) {
    if (!ignoreRemoval) outcome.excluded.push(messageId);
    return;
  }
  let declinedForChange = false;
  const published = await serialize(() =>
    publishGmailEvidence(
      db,
      {
        ...identity,
        runId: input.runId,
        executionPolicy,
        expected: prior,
        removed: true,
        onDecline: (reason) => {
          declinedForChange = reason === "changed";
          outcome.declined.push({ messageId, reason });
        },
      },
      async (tx, current, { recordEmail }) => {
        const existingIdentity = !current
          ? await readMailboxMessage(tx, identity)
          : null;
        if (fetched.missing && (current || !existingIdentity))
          await recordEmailRetrievalFailure(tx, {
            ...identity,
            runId: input.runId,
            httpStatus: fetched.missing.status,
            error: fetched.missing.message,
          });
        if (message && (current || !existingIdentity)) {
          const normalized = normalizeMessage(input.mailboxId, message);
          const search = memberSearchOwnership(input, prior, executionPolicy);
          await saveMailboxMetadata(tx, {
            ledgerPartyId: input.ledgerPartyId,
            mail: normalized.mail,
            checksum: await originalChecksum(normalized),
            executionPolicy: search.executionPolicy,
            memberSearch: search.memberSearch,
          });
        }
        await markEmailRemoved(tx, { ...identity, status: removed });
        recordEmail(await readEmail(tx, identity));
        return true;
      },
    ),
  );
  if (
    published ||
    (declinedForChange &&
      input.discoveryBatch &&
      input.runId &&
      (await hasDiscoveryRemoval(db, {
        ...identity,
        runId: input.runId,
        status: removed,
      })))
  )
    outcome[removed].push(messageId);
}

async function relatedEmailPreview(
  db: Database,
  input: IngestInput,
  messageId: string,
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
  serialize: ReturnType<typeof serializeGmailPublication>,
  publishedClassification?: MailboxClassification,
) {
  const email = await readEmail(db, { ...input, messageId });
  if (
    !email ||
    (publishedClassification ?? email.classification) !== "related" ||
    !emailCandidateSource.shape.checksum.safeParse(email.checksum).success ||
    (await deferClassificationRefresh(db, executionPolicy, email))
  )
    return null;
  const preview = await extractEmailCandidatePreview(
    db,
    {
      emailId: email.id,
      ledgerPartyId: input.ledgerPartyId,
      runId: input.runId,
      allowPendingClassification: publishedClassification === "related",
    },
    { choose: input.candidateChoice },
  );
  const result = await serialize(() =>
    publishGmailEvidence(
      db,
      {
        ledgerPartyId: input.ledgerPartyId,
        mailboxId: input.mailboxId,
        messageId,
        runId: input.runId,
        executionPolicy,
        expected: email,
        recordHandlingReceipt: false,
      },
      async (tx) => {
        await recordEmailCandidateObservation(tx, {
          emailId: email.id,
          preview,
          allowPendingClassification: publishedClassification === "related",
        });
        return { emailId: email.id, preview };
      },
    ),
  );
  if (result) await input.onCandidatePreview?.(result);
  return result;
}

const HISTORY_ACQUISITION_BATCH_SIZE = 25;

/**
 * Batch metadata-only history acquisition (25 messages/txn on the mail lane),
 * leaving `emailState` dirty for async batched reconciliation.
 */
async function ingestHistoryAcquisitionBatches(
  db: Database,
  provider: GmailProvider,
  input: IngestInput,
  ids: readonly string[],
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
  outcome: GmailIngestOutcome,
): Promise<GmailIngestOutcome> {
  const manifest = await compiledRefreshManifest();
  const dependencies = dependencyStamps(
    manifest,
    (input.refreshDependencies ?? []).map((stamp) => stamp.feature),
  );
  const ownerPartyId = ledgerPartyId.parse(input.ledgerPartyId);
  let handled = 0;
  let replayUnrelated = false;
  for (
    let start = 0;
    start < ids.length;
    start += HISTORY_ACQUISITION_BATCH_SIZE
  ) {
    const chunk = ids.slice(start, start + HISTORY_ACQUISITION_BATCH_SIZE);
    const existing = await readExistingGmailMessageIds(db, {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageIds: chunk,
    });
    replayUnrelated ||= existing.size > 0;
    const prepared: HistoryAcquisitionBatchItem[] = [];
    let skippedInChunk = 0;
    for (const messageId of chunk) {
      if (existing.has(messageId)) {
        skippedInChunk += 1;
        continue;
      }
      const identity = {
        ledgerPartyId: input.ledgerPartyId,
        mailboxId: input.mailboxId,
        messageId,
      };
      const fetched = await fetchObservedMessage(
        db,
        provider,
        identity,
        input.runId,
      );
      const message = fetched.message;
      if (!message) {
        skippedInChunk += 1;
        continue;
      }
      if (message.id !== messageId)
        throw new Error("Gmail fetched a different message identity");
      if (hasExcludedGmailLabel(message.labelIds)) {
        skippedInChunk += 1;
        continue;
      }
      const normalized = normalizeMessage(identity.mailboxId, message);
      const checksum = await originalChecksum(normalized);
      const acquisitionRule = mailRelevanceRule(
        normalized.mail,
        gmailOriginalComplete(message, normalized) &&
          !gmailHasDroppedBodyParts(message) &&
          normalized.attachments.length === 0,
      );
      const classification: "unrelated" | "uncertain" =
        acquisitionRule?.classification ?? "uncertain";
      const reason = acquisitionRule?.reason ?? BROAD_MAIL_DEFERRED_REASON;
      const originalCapture = await captureGmailOriginal({
        ledgerPartyId: ownerPartyId,
        mailboxId: identity.mailboxId,
        messageId: identity.messageId,
        message,
        attachmentPayloads: new Map(),
      });
      prepared.push({
        messageId,
        checksum,
        sender: normalized.mail.headers.from?.trim() || null,
        subject: normalized.mail.headers.subject?.trim() || null,
        receivedAt: dateFromInternalDate(normalized.mail.internalDate),
        threadId: normalized.mail.threadId ?? null,
        historyId: normalized.mail.historyId ?? null,
        labelIds: normalized.mail.labelIds,
        classification,
        stage: "rule",
        reason,
        classificationVersion: MAILBOX_RESEARCH_VERSION,
        publication: { originalCapture },
        provenance: {
          dependencies,
          inputFingerprint: checksum,
          optionFingerprint: "",
          model: null,
        },
      });
    }
    if (prepared.length) {
      const batch = await publishHistoryAcquisitionBatch(db, {
        ledgerPartyId: input.ledgerPartyId,
        mailboxId: input.mailboxId,
        runId: input.runId,
        executionPolicy,
        items: prepared,
      });
      for (const item of batch.published) {
        if (item.classification === "unrelated")
          outcome.unrelated.push(item.messageId);
        else outcome.unretained.push(item.messageId);
      }
      for (const item of batch.declined) outcome.declined.push(item);
      replayUnrelated ||= batch.published.length < prepared.length;
    }
    handled += skippedInChunk + prepared.length;
    await input.onMessage?.(handled);
  }
  if (input.discoveryBatch && input.runId && replayUnrelated)
    outcome.unrelated = await readBroadDiscoveryUnrelatedIds(db, {
      ...input,
      runId: input.runId,
      messageIds: ids,
    });
  return outcome;
}

export async function ingestGmailMessages(
  db: Database,
  provider: GmailProvider,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageIds: readonly string[];
    triage?: MailTriage;
    isolatedDiscovery?: true;
    /** Let a discovery checkpoint count an original its sibling published. */
    discoveryBatch?: true;
    historyAcquisition?: boolean;
    historyFallback?: boolean;
    sessionClassification?: {
      runId: RunId;
      checksum: string;
      decision: MailboxClassificationDecision;
      publish: (
        tx: Database,
        current: NonNullable<PriorMessage>,
      ) => Promise<void>;
    };
    /** Routine residue after retained decisions; null leaves the classifier unchanged. */
    classifyUncertain?: (input: {
      ledgerPartyId: string;
      mailboxId: string;
      checksum: string;
      message: GmailMessage;
      normalized: GmailNormalizedMessage;
    }) => Promise<MailboxClassificationDecision | null>;
    relevance?: MailRelevance;
    candidateChoice?: EmailCandidateChoice;
    /**
     * Discovery-time settlement of a carrier's own notice. Every other related
     * Email stays pending for its Mail import Run.
     */
    settleCarrierNotice?: (
      db: Database,
      input: {
        runId: RunId;
        ledgerPartyId: z.output<typeof ledgerPartyId>;
        orderMailId: string;
        checksum: string;
      },
    ) => Promise<boolean>;
    /** Best-effort registration of a related Email's public tracking pages. */
    registerTrackingLinks?: (
      db: Database,
      input: {
        ledgerPartyId: z.output<typeof ledgerPartyId>;
        orderMailId: string;
      },
    ) => Promise<void>;
    onCandidatePreview?: (
      value: NonNullable<Awaited<ReturnType<typeof relatedEmailPreview>>>,
    ) => Promise<void>;
    runId?: RunId;
    /** Retain search acquisitions and atomically queue their classifier Run. */
    searchActor?: ActorContext;
    /** A verified search hit supplies its original and rechecks permission before publication locks anything. */
    selectedSearch?: {
      message: GmailMessage;
      assertCurrent: (tx: Database) => Promise<void>;
    };
    /**
     * A member's Reclassify: rerun every stage, including the relevance model,
     * and publish through `reclassifyPublication`.
     */
    reclassify?: boolean;
    /** Captured Email identity and checksum to fence reclassification publication against concurrent changes. */
    expectedEmails?: Readonly<
      Record<string, { emailId: string; checksum: string }>
    >;
    refreshStage?: "mailbox-triage" | "mailbox-relevance";
    refreshDependencies?: AiProvenance["dependencies"];
    storage?: OrderMailAttachmentStorage;
    contentStorage?: OrderMailContentStorage;
    onMessage?: (handled: number) => Promise<void>;
  },
): Promise<GmailIngestOutcome> {
  if (!input.mailboxId.trim() || input.mailboxId === "me")
    throw new Error("A stable Google account id is required");
  const storage = input.storage ?? productionOrderMailAttachmentStorage;
  const executionPolicy =
    input.searchActor || input.sessionClassification
      ? "classification_only"
      : await gmailExecutionPolicy(db, input.runId, input);
  const outcome: GmailIngestOutcome = {
    saved: [],
    orderMailIds: [],
    deleted: [],
    excluded: [],
    unrelated: [],
    unsettled: [],
    unretained: [],
    kept: [],
    declined: [],
    confirmed: [],
    candidatePreviews: [],
  };
  let handled = 0;
  const publishedEmailIds = new Set<string>();
  // Model calls overlap; mail-gated writes from one wave queue locally.
  const serialize = serializeGmailPublication();
  const ids = [...new Set(input.messageIds)];
  if (
    input.selectedSearch &&
    (ids.length !== 1 || ids[0] !== input.selectedSearch.message.id)
  )
    throw new Error(
      "A selected Gmail original must match the only message to acquire.",
    );
  if (
    input.historyAcquisition &&
    !input.triage &&
    !input.relevance &&
    !input.sessionClassification &&
    !input.searchActor &&
    !input.reclassify &&
    !input.refreshStage &&
    !input.expectedEmails
  )
    return ingestHistoryAcquisitionBatches(
      db,
      provider,
      input,
      ids,
      executionPolicy,
      outcome,
    );
  const processMessage = async (
    messageId: string,
    isolated?: ReturnType<typeof collectUncertainMail>["classify"],
  ) => {
    const identity = {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageId,
    };
    const beforeFetch = await readEmail(db, identity);
    const expectedTarget = input.expectedEmails?.[messageId];
    if (
      expectedTarget &&
      (!beforeFetch ||
        beforeFetch.id !== expectedTarget.emailId ||
        beforeFetch.checksum !== expectedTarget.checksum)
    ) {
      outcome.declined.push({
        messageId,
        reason: !beforeFetch ? "removed" : "changed",
      });
      handled += 1;
      await input.onMessage?.(handled);
      return;
    }
    if (
      input.historyAcquisition &&
      !input.triage &&
      !input.relevance &&
      beforeFetch
    ) {
      handled += 1;
      await input.onMessage?.(handled);
      return;
    }
    if (
      (!input.sessionClassification &&
        (await deferClassificationRefresh(db, executionPolicy, beforeFetch)) &&
        !(await missingSearchBody(db, input, beforeFetch))) ||
      beforeFetch?.classificationVersion ===
        HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION
    ) {
      if (input.runId && !input.sessionClassification)
        await serialize(() =>
          publishGmailEvidence(
            db,
            {
              ...identity,
              runId: input.runId,
              executionPolicy,
              expected: beforeFetch,
              onDecline: (reason) =>
                outcome.declined.push({ messageId, reason }),
            },
            async () => {
              throw new Error(
                "Email eligibility changed before publication; retrying",
              );
            },
          ),
        );
      handled += 1;
      await input.onMessage?.(handled);
      return;
    }
    const fetched = input.selectedSearch
      ? { message: input.selectedSearch.message, missing: null }
      : await fetchObservedMessage(db, provider, identity, input.runId);
    const message = fetched.message;
    if (message && message.id !== messageId)
      throw new Error("Gmail fetched a different message identity");
    const removed = !message
      ? "deleted"
      : hasExcludedGmailLabel(message.labelIds)
        ? "excluded"
        : null;
    if (removed) {
      await publishRemovedMessage(
        db,
        input,
        identity,
        beforeFetch,
        fetched,
        removed,
        executionPolicy,
        serialize,
        outcome,
      );
    } else if (message) {
      const normalized = normalizeMessage(identity.mailboxId, message);
      const checksum = await originalChecksum(normalized);
      let publishedEmailId: string | undefined;
      const acquired = await acquireEligible(
        db,
        provider,
        input,
        { message, identity, normalized, checksum, prior: beforeFetch },
        storage,
        executionPolicy,
        serialize,
        (emailId) => {
          publishedEmailId = emailId;
          publishedEmailIds.add(emailId);
        },
        isolated,
      );
      const result = await reuseDiscoveryOutcome(
        db,
        input,
        identity,
        checksum,
        acquired,
      );
      if (result.kind === "restored" || result.kind === "replayed_save") {
        outcome.saved.push(messageId);
        outcome.orderMailIds.push(result.orderMailId);
      } else if (result.kind === "saved") {
        const settled = await settleSavedMail(
          db,
          input,
          result,
          executionPolicy,
          serialize,
          async () => {
            if (!publishedEmailId) return;
            // The rule reads the Email's reconciled classification.
            await reconcileEmail(db, publishedEmailId);
            publishedEmailIds.delete(publishedEmailId);
          },
        );
        const preview =
          input.sessionClassification || result.isolated || settled
            ? null
            : await relatedEmailPreview(
                db,
                input,
                messageId,
                executionPolicy,
                serialize,
                result.classification,
              );
        if (
          input.sessionClassification ||
          !(await deferClassificationRefresh(
            db,
            executionPolicy,
            await readEmail(db, identity),
          ))
        ) {
          outcome.saved.push(messageId);
          if (!settled || input.discoveryBatch) {
            outcome.orderMailIds.push(result.orderMailId);
          }
          if (preview) outcome.candidatePreviews.push(preview);
        }
      } else recordUnsavedOutcome(outcome, messageId, result);
    }
    handled += 1;
    await input.onMessage?.(handled);
  };
  if (
    !input.isolatedDiscovery ||
    input.historyAcquisition ||
    input.sessionClassification ||
    !input.runId ||
    input.searchActor ||
    input.reclassify ||
    input.refreshStage ||
    input.triage ||
    input.relevance ||
    preparingAiInputs() ||
    preparingWithoutProviders()
  ) {
    try {
      for (const id of ids) await processMessage(id);
    } finally {
      // Reconcile published emails directly outside publishGmailEvidence.
      if (!input.historyAcquisition && publishedEmailIds.size > 0) {
        for (const id of publishedEmailIds) {
          await reconcileEmail(db, id);
        }
      }
    }
    return outcome;
  }
  const classifyUncertainMail = classifyUncertainMailFor(db, {
    runId: input.runId,
  });
  // Wait for all acquisitions in a wave to step out before moving the mailbox cursor.
  try {
    for (let start = 0; start < ids.length; start += 8) {
      const wave = ids.slice(start, start + 8);
      const isolated = collectUncertainMail(wave, (refs) =>
        classifyUncertainMail(input, refs),
      );
      const results = await Promise.allSettled(
        wave.map((id) =>
          processMessage(id, isolated.classify).finally(() =>
            isolated.finish(id),
          ),
        ),
      );
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
    }
  } finally {
    if (publishedEmailIds.size > 0) {
      for (const id of publishedEmailIds) {
        await reconcileEmail(db, id);
      }
    }
  }
  return outcome;
}
