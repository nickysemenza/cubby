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
  mailboxClassification,
  mailboxClassificationStage,
  type MailboxClassification,
  type MailboxClassificationDecision,
} from "@cubby/schemas/mailbox-research";

import { findErrorCause } from "~/lib/error-diagnostics";
import {
  preparingAiInputs,
  preparingWithoutProviders,
  withAiInputs,
} from "~/server/ai/evaluation-inputs";
import type { Database } from "~/server/db";
import {
  hasAcceptedEmailAssociation,
  isEmailLinked,
} from "~/server/domains/email/repo/email";
import { discardMailAttachmentUpload } from "~/server/domains/mail/repo/mail-attachment-uploads";
import {
  readRetainedMail,
  readRetainedMailIdentity,
} from "~/server/domains/mail/repo/retained-mail";
import { originalChecksum } from "~/server/domains/purchase-import/repo/gmail/checksum";
import {
  droppedBodyParts,
  normalizeMessage,
} from "~/server/domains/purchase-import/repo/gmail/normalize";
import { captureGmailOriginal } from "~/server/domains/purchase-import/repo/gmail/original-capture";
import {
  GmailApiError,
  type GmailProvider,
  type GmailMessage,
  type GmailMessagePart,
  type GmailNormalizedMessage,
} from "~/server/domains/purchase-import/repo/gmail/types";
import { readEmailMailKeys } from "~/server/domains/purchase-import/repo/mail-rule-evidence";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/server/domains/purchase-import/repo/mail-source-identity";
import { AskAbandonedError, AskRejectedError } from "~/server/kernel/api";
import { WorkDeferredError } from "~/server/kernel/work-errors";

import {
  deferClassificationRefresh,
  publishGmailEvidence,
} from "../../repo/gmail/admitted-source";
import {
  productionOrderMailAttachmentStorage,
  type OrderMailAttachmentStorage,
} from "../../repo/gmail/attachment-storage";
import { gmailExecutionPolicy } from "../../repo/gmail/execution-policy";
import {
  hasStoredClassificationForChecksum,
  hasRetainedOrderMailContent,
  readMemberClassification,
  restoreMissingOrderMailBody,
  restoreOrderMailContent,
} from "../../repo/gmail/ingest-state";
import {
  recordEmailClassificationObservation,
  recordEmailCandidateObservation,
  recordEmailRetrievalFailure,
  recordEmailClassificationApplication,
} from "../../repo/gmail/observations";
import {
  attachmentHasRetainedBytes,
  clearUnrelatedOriginal,
  readEmail,
  saveEmail,
  saveMailboxMetadata,
  markEmailRemoved,
  prepareOrderMailAttachment,
  publishStagedOrderMailAttachment,
  type PreparedOrderMailAttachment,
  reserveGmailAttachmentUploads,
  upsertOrderMail,
} from "../../repo/gmail/persistence";
import { queueSearchClassification } from "../../repo/gmail/reclassify-state";
import { readSenderHistory } from "../../repo/gmail/sender-history";
import {
  readSenderTemplateRoute,
  recordSenderTemplateDisagreement,
  recordSenderTemplateUse,
  senderRouteReason,
  senderRoutingInput,
} from "../../repo/gmail/sender-template-routing";
import { isGmailAuthorizationFailure } from "../../repo/gmail/tokens";
import { mailLifecycleEvent } from "../mail-import-rule";
import {
  extractEmailCandidatePreview,
  type EmailCandidateChoice,
} from "./candidate-extraction";
import { interpretMailRelevance, type MailRelevance } from "./relevance";
import {
  gmailOriginalComplete,
  routeGmailMessage,
  type MailTriage,
} from "./triage";
import type { GmailClassificationCall } from "./triage-model";

export type GmailIngestOutcome = {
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
        const { productionMailTriage } = await import("./triage-model");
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
        const { productionMailRelevance } = await import("./triage-model");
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
) => {
  const orderMailId = await upsertOrderMail(
    db,
    identity.ledgerPartyId,
    normalized.mail,
    checksum,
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
  if (decision.classification !== "uncertain" || !relevance) return decision;
  const settled = await relevance().catch((error: unknown) => {
    if (error instanceof AskAbandonedError) return null;
    // The provider cannot read this message, such as a password-protected
    // attachment: it stays uncertain, saying why, and the page moves on.
    const rejected = findErrorCause(
      error,
      (cause): cause is AskRejectedError => cause instanceof AskRejectedError,
    );
    if (rejected) return rejected;
    throw error;
  });
  if (settled instanceof AskRejectedError)
    return { ...decision, reason: settled.message.slice(0, 600) };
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
  const { dependencyStamps } =
    await import("~/server/ai/policy/refresh-manifest");
  const manifest = await (
    await import("~/server/ai/policy/refresh-manifest")
  ).compiledRefreshManifest();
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
      error instanceof WorkDeferredError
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
  for (const attachment of normalized.attachments) {
    if (
      orderMailId &&
      (await attachmentHasRetainedBytes(db, {
        orderMailId: orderMailId,
        attachment,
      }))
    )
      continue;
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
  const keys = await reserveGmailAttachmentUploads(db, {
    orderMailId,
    attachments: normalized.attachments,
    payloads: transientAttachments,
  });
  const prepared = new Map<string, PreparedOrderMailAttachment>();
  try {
    for (const attachment of normalized.attachments)
      prepared.set(
        attachment.sourceKey,
        await prepareOrderMailAttachment(db, {
          attachment,
          payload:
            attachment.dataBase64Url ??
            transientAttachments.get(attachment.sourceKey),
          uploadKey: keys.get(attachment.sourceKey),
          storage,
        }),
      );
    return { prepared, keys: new Set(keys.values()) };
  } catch (error) {
    const failures = await discardPreparedGmailKeys(
      db,
      new Set(keys.values()),
      storage,
    );
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Attachment preparation and cleanup failed",
        { cause: error },
      );
    throw error;
  }
}

function recordUnsavedOutcome(
  outcome: GmailIngestOutcome,
  messageId: string,
  result: Exclude<GmailAcquisitionOutcome, { kind: "saved" | "restored" }>,
) {
  if (result.kind === "kept")
    outcome.kept.push({ messageId, reason: result.reason });
  else if (result.kind !== "skipped") outcome[result.kind].push(messageId);
}

type GmailAcquisitionOutcome =
  | { kind: "saved"; orderMailId: string; senderRouted?: boolean }
  | { kind: "restored"; orderMailId: string }
  | { kind: "kept"; reason: ReclassifyKeptReason }
  | {
      kind: "unrelated" | "unsettled" | "unretained" | "skipped" | "confirmed";
    };

async function discardPreparedGmailKeys(
  db: Database,
  keys: ReadonlySet<string>,
  storage: OrderMailAttachmentStorage,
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
  const [retained] = await readRetainedMail(db, {
    ledgerPartyIds: [prior.ledgerPartyId],
    orderMailIds: [prior.orderMailId],
  });
  return retained?.rawChecksum === prior.checksum &&
    !retained.content.bodyText?.trim() &&
    !retained.content.bodyHtml?.trim()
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

  return publishGmailEvidence(
    db,
    {
      ...identity,
      executionPolicy: "classification_only",
      expected: prior,
      restoreOriginalChecksum: checksum,
      recordHandlingReceipt: false,
    },
    async (tx) => {
      const orderMailId = await restoreMissingOrderMailBody(tx, {
        emailId: prior.id,
        orderMailId: retained.id,
        checksum,
        bodyText: normalized.mail.bodyText,
        bodyHtml: normalized.mail.bodyHtml,
      });
      return orderMailId
        ? { kind: "restored" as const, orderMailId }
        : { kind: "skipped" as const };
    },
  );
}

/** Same residue boundary for the ordinary classifier, shadow checks and a batched caller. */
async function classifyUncertainGmail(
  db: Database,
  input: IngestInput,
  message: GmailMessage,
  normalized: GmailNormalizedMessage,
  checksum: string,
  triage: MailTriage,
  shadow: boolean,
) {
  const answer =
    !shadow && !input.reclassify && !input.refreshStage
      ? await input.classifyUncertain?.({
          ledgerPartyId: input.ledgerPartyId,
          mailboxId: input.mailboxId,
          checksum,
          message,
          normalized,
        })
      : null;
  return (
    answer ??
    (
      await routeGmailMessage(
        message,
        normalized,
        triage,
        undefined,
        (sender) =>
          readSenderHistory(db, {
            ledgerPartyId: input.ledgerPartyId,
            ...sender,
          }),
      )
    ).decision
  );
}

function independentlyClassifiedKind(
  decision: MailboxClassificationDecision,
  normalized: GmailNormalizedMessage,
) {
  if (decision.classification === "unrelated") return "unrelated";
  if (decision.classification !== "related") return null;
  const event = mailLifecycleEvent(
    normalized.mail.headers.subject ?? null,
    [normalized.mail.bodyText, normalized.mail.bodyHtml].join("\n"),
  );
  return event === "shipped" || event === "delivered"
    ? "status_notice"
    : "order_related";
}

function hasAttachedMessage(part: GmailMessagePart): boolean {
  return (
    part.mimeType?.toLowerCase() === "message/rfc822" ||
    (part.parts ?? []).some(hasAttachedMessage)
  );
}

function senderTemplateInput(
  input: IngestInput,
  message: GmailMessage,
  normalized: GmailNormalizedMessage,
  unchanged: boolean,
) {
  if (
    !input.runId ||
    input.searchActor ||
    input.reclassify ||
    input.refreshStage ||
    unchanged ||
    !gmailOriginalComplete(message, normalized) ||
    (message.payload &&
      (droppedBodyParts(message.payload) ||
        hasAttachedMessage(message.payload)))
  )
    return null;
  return senderRoutingInput(
    ledgerPartyId.parse(input.ledgerPartyId),
    normalized,
  );
}

async function acquireEligible(
  db: Database,
  provider: GmailProvider,
  input: IngestInput,
  message: GmailMessage,
  identity: MessageIdentity,
  storage: OrderMailAttachmentStorage,
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
  prior: PriorMessage,
): Promise<GmailAcquisitionOutcome> {
  const normalized = normalizeMessage(identity.mailboxId, message);
  const checksum = await originalChecksum(normalized);
  const restored = await restoreSearchedOriginal(
    db,
    input,
    prior,
    identity,
    message,
    normalized,
    checksum,
  );
  if (restored) return restored;
  if (
    (await deferClassificationRefresh(db, executionPolicy, prior)) ||
    prior?.classificationVersion === HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION
  ) {
    await publishGmailEvidence(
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
    );
    return { kind: "skipped" };
  }
  const unchanged =
    !input.reclassify && (await unchangedClassification(db, prior, checksum));
  const search = memberSearchOwnership(input, prior, executionPolicy);
  const publication: Parameters<typeof publishGmailEvidence>[1] = {
    ...identity,
    runId: input.runId,
    executionPolicy,
    expected: prior,
    observationId: null,
  };
  const metadata = {
    ledgerPartyId: input.ledgerPartyId,
    mail: normalized.mail,
    checksum,
    executionPolicy: search.executionPolicy,
    memberSearch: search.memberSearch,
  };
  const replay =
    search.replay ?? (unchanged ? unchangedRetainedOutcome(prior) : null);
  if (replay)
    return (
      (await publishGmailEvidence<GmailAcquisitionOutcome>(
        db,
        publication,
        async (tx) => {
          await saveMailboxMetadata(tx, metadata);
          if (
            input.searchActor &&
            prior?.classification === "uncertain" &&
            (prior.classificationStage === "rule" ||
              prior.classificationStage === null)
          )
            await queueSearchClassification(tx, input.searchActor, prior);
          return replay;
        },
      )) ?? { kind: "skipped" }
    );
  const template = await senderTemplateInput(
    input,
    message,
    normalized,
    unchanged,
  );
  // Only previously unclassified mail is eligible. The ordinary path still
  // owns reclassification and retained sources with accepted outcomes.
  const senderMatch =
    template && !prior?.classification && !prior?.orderMailId && !prior?.runId
      ? await readSenderTemplateRoute(db, template)
      : null;
  const senderRoute = senderMatch?.route ?? null;
  let triageCall: GmailClassificationCall | null = null;
  let relevanceCall: GmailClassificationCall | null = null;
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
    return (
      (await publishGmailEvidence<GmailAcquisitionOutcome>(
        db,
        publication,
        async (tx) => {
          await saveMailboxMetadata(tx, metadata);
          return { kind: "kept", reason: held };
        },
      )) ?? { kind: "skipped" }
    );
  const ports = routingPorts(db, input, prior?.id ?? null, (call) => {
    if (call.operation === "mailbox-triage") triageCall = call;
    else if (call.operation === "mailbox-relevance") relevanceCall = call;
  });
  const transientAttachments = new Map<string, string>();
  const classification = await withAiInputs(
    preparingAiInputs(),
    () =>
      classifyMessage(
        unchanged ||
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
          : () =>
              senderRoute && !senderRoute.sampled
                ? Promise.resolve({
                    classification:
                      senderRoute.kind === "unrelated"
                        ? "unrelated"
                        : "related",
                    stage: "rule",
                    reason: senderRouteReason(senderRoute),
                  })
                : classifyUncertainGmail(
                    db,
                    input,
                    message,
                    normalized,
                    checksum,
                    ports.triage,
                    Boolean(senderRoute?.sampled),
                  ),
        input.searchActor ||
          (unchanged &&
            !input.refreshStage &&
            prior?.classificationStage === "model")
          ? null
          : () =>
              interpretMailRelevance(
                provider,
                normalized,
                ports.relevance,
                gmailOriginalComplete(message, normalized),
                (sourceKey, encoded) =>
                  transientAttachments.set(sourceKey, encoded),
              ),
      ),
    { providerFree: preparingWithoutProviders() },
  );
  const decision = classification.result;
  if (
    await deferClassificationRefresh(
      db,
      executionPolicy,
      await readEmail(db, identity),
    )
  ) {
    await publishGmailEvidence(db, publication, async () => {
      throw new Error("Email eligibility changed; retrying");
    });
    return { kind: "skipped" };
  }
  const keptBySender =
    senderRoute?.kind === "unrelated" && !senderRoute.sampled;
  const retain =
    keptBySender ||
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
      )
    : {
        prepared: new Map<string, PreparedOrderMailAttachment>(),
        keys: new Set<string>(),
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

    const value = (await publishGmailEvidence<GmailAcquisitionOutcome>(
      db,
      publication,
      async (tx, current, { recordObservation }) => {
        await saveMailboxMetadata(tx, metadata);
        const saved = await readEmail(tx, identity);
        let appliedRoute = senderRoute;
        if (template && senderMatch?.disagreedEmailId && input.runId)
          await recordSenderTemplateDisagreement(
            tx,
            input.runId,
            template,
            senderMatch.disagreedEmailId,
          );
        if (template && senderRoute && input.runId && saved) {
          const stillEligible = (await readSenderTemplateRoute(tx, template))
            ?.route;
          if (stillEligible?.kind !== senderRoute.kind) {
            if (!senderRoute.sampled)
              throw new Error("Sender template eligibility changed; retrying");
            appliedRoute = null;
          } else {
            const compared = senderRoute.sampled
              ? independentlyClassifiedKind(decision, normalized)
              : null;
            appliedRoute = {
              ...stillEligible,
              agreed: compared === null ? null : compared === senderRoute.kind,
            };
            await recordSenderTemplateUse(
              tx,
              input.runId,
              saved.id,
              template,
              appliedRoute,
            );
          }
        }
        const observation = input.searchActor
          ? null
          : await observeClassification(
              tx,
              input,
              identity,
              saved,
              checksum,
              decision,
              unchanged,
              classificationCallFor(decision.stage, triageCall, relevanceCall),
              [triageCall, relevanceCall],
              {
                originalCapture,
                ...(template && {
                  senderTemplate: {
                    family: template.family,
                    attachments: template.attachments,
                    ...(appliedRoute && { route: appliedRoute }),
                  },
                }),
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
          input.reclassify && current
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
          const protectedOriginal = await clearUnrelatedOriginal(
            tx,
            identity,
            storage,
          );
          if (protectedOriginal)
            return protectOriginalOutcome(
              tx,
              identity,
              protectedOriginal,
              current,
            );
          await saveEmail(tx, {
            ...identity,
            ...recorded,
            checksum,
            classification: decision.classification,
            // Without retained bytes nothing can import it; pending with no
            // retained content is never admitted (`importPendingEmails`).
            status:
              decision.classification === "unrelated" ? "completed" : "pending",
          });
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
        await saveEmail(tx, {
          ...identity,
          ...recorded,
          checksum,
          classification: decision.classification,
          status: "pending",
          orderMailId: current?.orderMailId,
        });
        const orderMailId = await retainOriginal(
          tx,
          identity,
          normalized,
          checksum,
          staged.prepared,
        );
        await saveEmail(tx, {
          ...identity,
          ...recorded,
          checksum,
          classification: decision.classification,
          status: keptBySender ? "completed" : "pending",
          orderMailId,
        });
        await restoreOrderMailContent(tx, orderMailId);
        // Exact-linking keys come from the retained content, as a claim reads it.
        const [retained] = await readRetainedMail(tx, {
          ledgerPartyIds: [ledgerPartyId.parse(identity.ledgerPartyId)],
          orderMailIds: [orderMailId],
        });
        if (retained && !keptBySender) await readEmailMailKeys(tx, retained);
        if (keptBySender) {
          if (observation)
            await recordEmailClassificationApplication(tx, observation.id);
          return { kind: "unrelated" };
        }
        if (input.searchActor) {
          const saved = await readEmail(tx, identity);
          if (!saved) throw new Error("Search Email was not retained");
          const classifier = await queueSearchClassification(
            tx,
            input.searchActor,
            saved,
          );
          await saveEmail(tx, {
            ...identity,
            checksum,
            classification: "uncertain",
            status: "pending",
            orderMailId,
            classificationReason: `Awaiting classification in ${classifier.shortcode}`,
          });
        }
        if (observation)
          await recordEmailClassificationApplication(tx, observation.id);
        if (
          decision.classification === "related" &&
          (input.reclassify ||
            (current?.checksum !== checksum && current?.runId))
        )
          await (
            await import("~/server/workflows/background-tasks/publish")
          ).publishBackgroundTasks(
            tx,
            [
              {
                kind: "maintenance.purchase-discovery",
                requestedAt: new Date().toISOString(),
              },
            ],
            { source: "mail-classified" },
          );
        return {
          kind: "saved",
          orderMailId,
          senderRouted: appliedRoute !== null && !appliedRoute.sampled,
        };
      },
    )) ?? { kind: "skipped" };
    outcome = { kind: "success", value };
  } catch (error) {
    outcome = { kind: "failed", error };
  }
  const failures = await discardPreparedGmailKeys(db, staged.keys, storage);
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

async function relatedEmailPreview(
  db: Database,
  input: IngestInput,
  messageId: string,
  executionPolicy: Awaited<ReturnType<typeof gmailExecutionPolicy>>,
) {
  const email = await readEmail(db, { ...input, messageId });
  if (
    !email ||
    email.classification !== "related" ||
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
    },
    { choose: input.candidateChoice },
  );
  const result = await publishGmailEvidence(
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
      await recordEmailCandidateObservation(tx, { emailId: email.id, preview });
      return { emailId: email.id, preview };
    },
  );
  if (result) await input.onCandidatePreview?.(result);
  return result;
}

/** Sequential transient routing precedes all original-content and attachment writes. */
async function reportAcquisitionProgress(input: IngestInput, handled: number) {
  await input.onMessage?.(handled);
}

export async function ingestGmailMessages(
  db: Database,
  provider: GmailProvider,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageIds: readonly string[];
    triage?: MailTriage;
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
    onCandidatePreview?: (
      value: NonNullable<Awaited<ReturnType<typeof relatedEmailPreview>>>,
    ) => Promise<void>;
    runId?: RunId;
    /** Retain search acquisitions and atomically queue their classifier Run. */
    searchActor?: ActorContext;
    /**
     * A member's Reclassify: rerun every stage, including the relevance model,
     * and publish through `reclassifyPublication`.
     */
    reclassify?: boolean;
    refreshStage?: "mailbox-triage" | "mailbox-relevance";
    refreshDependencies?: AiProvenance["dependencies"];
    storage?: OrderMailAttachmentStorage;
    onMessage?: (handled: number) => Promise<void>;
  },
): Promise<GmailIngestOutcome> {
  if (!input.mailboxId.trim() || input.mailboxId === "me")
    throw new Error("A stable Google account id is required");
  const storage = input.storage ?? productionOrderMailAttachmentStorage;
  const executionPolicy = input.searchActor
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
    confirmed: [],
    candidatePreviews: [],
  };
  let handled = 0;
  for (const messageId of new Set(input.messageIds)) {
    const identity = {
      ledgerPartyId: input.ledgerPartyId,
      mailboxId: input.mailboxId,
      messageId,
    };
    const beforeFetch = await readEmail(db, identity);
    if (
      ((await deferClassificationRefresh(db, executionPolicy, beforeFetch)) &&
        !(await missingSearchBody(db, input, beforeFetch))) ||
      beforeFetch?.classificationVersion ===
        HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION
    ) {
      if (input.runId)
        await publishGmailEvidence(
          db,
          {
            ...identity,
            runId: input.runId,
            executionPolicy,
            expected: beforeFetch,
          },
          async () => {
            throw new Error(
              "Email eligibility changed before publication; retrying",
            );
          },
        );
      handled += 1;
      await reportAcquisitionProgress(input, handled);
      continue;
    }
    const fetched = await fetchObservedMessage(
      db,
      provider,
      identity,
      input.runId,
    );
    const message = fetched.message;
    if (message && message.id !== messageId)
      throw new Error("Gmail fetched a different message identity");
    const removed = !message
      ? "deleted"
      : message.labelIds?.some((label) => label === "SPAM" || label === "TRASH")
        ? "excluded"
        : null;
    if (removed) {
      const published = await publishGmailEvidence(
        db,
        {
          ...identity,
          runId: input.runId,
          executionPolicy,
          expected: beforeFetch,
          removed: true,
        },
        async (tx) => {
          if (fetched.missing)
            await recordEmailRetrievalFailure(tx, {
              ...identity,
              runId: input.runId,
              httpStatus: fetched.missing.status,
              error: fetched.missing.message,
            });
          if (message) {
            const normalized = normalizeMessage(input.mailboxId, message);
            const search = memberSearchOwnership(
              input,
              beforeFetch,
              executionPolicy,
            );
            await saveMailboxMetadata(tx, {
              ledgerPartyId: input.ledgerPartyId,
              mail: normalized.mail,
              checksum: await originalChecksum(normalized),
              executionPolicy: search.executionPolicy,
              memberSearch: search.memberSearch,
            });
          }
          await markEmailRemoved(tx, { ...identity, status: removed });
          return true;
        },
      );
      if (published) outcome[removed].push(messageId);
    } else if (message) {
      const result = await acquireEligible(
        db,
        provider,
        input,
        message,
        identity,
        storage,
        executionPolicy,
        beforeFetch,
      );
      if (result.kind === "restored") {
        outcome.saved.push(messageId);
        outcome.orderMailIds.push(result.orderMailId);
      } else if (result.kind === "saved") {
        const preview = result.senderRouted
          ? null
          : await relatedEmailPreview(db, input, messageId, executionPolicy);
        if (
          !(await deferClassificationRefresh(
            db,
            executionPolicy,
            await readEmail(db, identity),
          ))
        ) {
          outcome.saved.push(messageId);
          outcome.orderMailIds.push(result.orderMailId);
          if (preview) outcome.candidatePreviews.push(preview);
        }
      } else recordUnsavedOutcome(outcome, messageId, result);
    }
    handled += 1;
    await reportAcquisitionProgress(input, handled);
  }
  return outcome;
}
