import {
  emailImportOutcome,
  emailImportOutcomeDetail,
  type EmailLinkProposer,
  MAIL_IMPORT_GAP_EXECUTOR,
  MAIL_IMPORT_GAP_OUTCOME,
  mailImportQuestion,
} from "@cubby/schemas/email-fields";
import {
  emailRelationshipResult,
  emailPurchaseFact,
} from "@cubby/schemas/email-relationship-facts";
import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId, shortcodeSchema } from "@cubby/schemas/identifiers";
import {
  decisionChannel,
  type KernelGapAction,
} from "@cubby/schemas/kernel/stage";
import { sourceActor } from "@cubby/schemas/kernel/stage";
import { mailOutcomeSnapshot } from "@cubby/schemas/mail-import-outcome";
import { emailStatus } from "@cubby/schemas/mailbox-research";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sql, type SQL } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { distinctSenderDomain, senderAddress } from "~/lib/vendor/domains";
import { user } from "~/server/db/auth.schema";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  canonicalUuids,
  householdDaySqlText,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { decision } from "~/server/db/kernel-schema";
import { recordKey } from "~/server/db/kernel-schema";
import { emailReadSnapshot } from "~/server/db/read-snapshot-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  emailClassificationObservation,
  orderMailEvent,
  sourceOrderObservation,
  purchase,
  shipment,
  shopOrder,
  vendorAccount,
  ledgerParty,
  runOperation,
  run,
  orderMail,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  emailLinkDecisionsForEmailsSql,
  emailLinkDecisionsReadForEmails,
} from "~/server/domains/email/repo/email-decision-sql";
import {
  emailEvidence,
  emailPredictionEvidence,
  emailStateColumns,
} from "~/server/domains/email/repo/email-evidence";
import type { emailLinkProjection } from "~/server/domains/email/repo/email-link-decision";
import { purchaseLinkQuestionActions } from "~/server/domains/email/repo/email-purchase-decision";
import {
  emailPurchaseChoiceBasis,
  emailLinkGroup,
  foldScopedEmailPurchaseFacts,
  strongestLinkState,
  emailSuggestedEvidenceSql,
  readExactOrderLinkCandidates,
  SUGGESTION_WINDOW_DAYS,
} from "~/server/domains/email/repo/email-purchase-links";
import { originalEvents } from "~/server/domains/email/repo/email-read-indexes";
import {
  EMAIL_IMPORT_RESEARCH,
  PURCHASE_LINK_QUESTION_REASON,
  PURCHASER_QUESTION_REASON,
  readEmailImportQuestionReasons,
} from "~/server/domains/email/repo/import-question-policy";
import { vendorPurchases } from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import {
  importAttemptsExhausted,
  MAIL_IMPORT_ATTEMPTS_PER_REVISION,
  mailRunEndedTransiently,
  releaseRecoveredMailRunEmail,
} from "~/server/domains/purchase-import/repo/mail-run-membership";
import { purchaserQuestionActions } from "~/server/domains/purchase-import/repo/purchaser-evidence";
import {
  findPurchasesForEmailViaShipment,
  purchaseOwnerMatchesParty,
  type EmailShipmentPurchaseLink,
} from "~/server/domains/purchase-money/repo/fulfillment-graph";
import { orderEvidence } from "~/server/domains/purchase-money/repo/order-evidence";
import {
  purchaserMembers,
  purchaserSender,
} from "~/server/domains/purchase-money/repo/purchaser-read-indexes";
import { standingPurchasers } from "~/server/domains/vendor-account/repo/purchaser-key";
import {
  offersStandingFact,
  standingFactKey,
} from "~/server/domains/work/repo/standing-fact-keys";
import {
  defineEvidence,
  bindingWritesFor,
  defineReadIndex,
  effectiveBindings,
  defineReconciler,
  indexKey,
  everyScopeRule,
  rowKey,
  rowRule,
  scopeOwnerKey,
  source,
  uuidValues,
  valuesAsScopeKeys,
  writes,
  recordSubject,
  type Binding,
  type Dependents,
  type Pure,
  type ScopeReads,
} from "~/server/kernel/declare";
import { entityShortcodes } from "~/server/kernel/identity-keys";
import { decisionKey } from "~/server/kernel/keys";

export { emailPredictionEvidence };

export const emailLinkEventEvidence = defineEvidence({
  kind: "email.order-event",
  table: orderMailEvent,
  keys: (row) => [rowKey("OrderMailEvent", row.id)],
  discovers: () => [],
});
/**
 * Per-Email read indexes. Each indexed column is set once at insert and never
 * updated, so a row never moves between memberships.
 */
/** Matches `EmailClassificationObservation_email_idx`. */
const emailPredictions = defineReadIndex(emailClassificationObservation, {
  name: "emailPrediction.email",
  values: (row) => [row.emailId],
  where: (values) =>
    sql`${emailClassificationObservation.emailId} = ANY(${columnArrayParam(values)})`,
});
/** Matches `SourceOrderObservation_email_idx`. */
const emailOrderObservations = defineReadIndex(sourceOrderObservation, {
  name: "orderObservation.email",
  values: (row) => (row.emailId ? [row.emailId] : []),
  where: (values) =>
    sql`${sourceOrderObservation.emailId} = ANY(${columnArrayParam(values)})`,
});
/** Email link decisions by the order event they name; matches `Decision_link_event_idx`. */
const emailLinkGroups = defineReadIndex(decision, {
  name: "emailLink.group",
  standing: true,
  values: (row) =>
    row.subject.startsWith("emailLinkGroup:") ? [row.subject] : [],
  where: (values) => sql`${decision.subject} = ANY(${textArrayParam(values)})`,
});

const linkedEvent = z.object({ eventId: z.string() });
const purchaseShortcode = shortcodeSchema("purchase");
const eventLinkDecisions = defineReadIndex(decision, {
  name: "decisionLink.event",
  values: (row) => {
    if (!row.field?.startsWith("link:")) return [];
    const parsed = linkedEvent.safeParse(row.value);
    return parsed.success ? [parsed.data.eventId] : [];
  },
  where: (values) =>
    sql`${decision.field} LIKE 'link:%' AND ${decision.value}->>'eventId' = ANY(${textArrayParam(values)})`,
});
/**
 * Matches `RunOperation_mail_outcome_email_idx`; outcomeFor reads only these
 * rows. Only a string target can equal an Email id, so other JSON values join
 * no membership.
 */
/**
 * Purchase search memberships: equal order ids, and the Vendor's Purchases for
 * the amount and date branch. Values include deleted Purchases, so a deletion
 * raises the same key. Matches `Purchase_orderId_gin_idx` and
 * `Purchase_vendorId_idx`.
 */
const orderPurchaseCandidates = defineReadIndex(purchase, {
  name: "purchase.order",
  values: (row) => (row.orderId !== null ? [row.orderId] : []),
  where: (values) => sql`${purchase.orderId} = ANY(${textArrayParam(values)})`,
});
const vendorPurchaseCandidates = defineReadIndex(purchase, {
  name: "purchase.vendor",
  values: (row) => (row.vendorId !== null ? [row.vendorId] : []),
  where: (values) =>
    sql`${purchase.vendorId} = ANY(${columnArrayParam(values)})`,
});
const purchaseColumns = [
  "vendorId",
  "orderId",
  "vendorAccountId",
  "purchaserOverrideId",
  "statedTotal",
  "date",
  "deletedAt",
] as const;
const recordKeyColumns = [
  "scopeKind",
  "scopeKey",
  "entity",
  "entityId",
  "mergedAt",
] as const;
const outcomeTarget = z.object({ target: z.object({ entityId: z.string() }) });
const emailOutcomes = defineReadIndex(runOperation, {
  name: "runOperation.mailOutcome",
  values: (row) => {
    const result = row.result;
    if (
      row.kind !== "target_outcome" ||
      !result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      !Object.hasOwn(result, "mailOutcome")
    )
      return [];
    const parsed = outcomeTarget.safeParse(result);
    return parsed.success ? [parsed.data.target.entityId] : [];
  },
  where: (values) =>
    sql`${runOperation.kind} = 'target_outcome' AND ${runOperation.result}->'mailOutcome' IS NOT NULL
      AND ${runOperation.result} #>> '{target,entityId}' = ANY(${textArrayParam(values)})`,
});

const emailStateRecords = writes(email, emailStateColumns, {
  projection: "columns",
  review: { money: [], ownership: [] },
});
const emailStateSnapshot = writes(
  emailReadSnapshot,
  [
    "relationshipFacts",
    "relationshipFactsComputedAt",
    "relationshipFactsDecision",
    "relationshipFactsSort",
  ],
  { projection: "row", review: { money: [], ownership: [] } },
);
type Input = {
  key: string;
  row: typeof email.$inferSelect | undefined;
  predictions: (typeof emailClassificationObservation.$inferSelect)[];
  observations: (typeof sourceOrderObservation.$inferSelect)[];
  events: (typeof orderMailEvent.$inferSelect)[];
  purchases: (typeof purchase.$inferSelect)[];
  accounts: (typeof vendorAccount.$inferSelect)[];
  owners: (typeof recordKey.$inferSelect)[];
  bindings: Binding[];
  links: (typeof emailLinkProjection.$inferSelect)[];
  groups: Map<string, string>;
  standingLinks: (typeof decision.$inferSelect)[];
  suggestions: {
    emailId: string;
    purchaseId: string;
    eventId: string;
    automatic: boolean;
  }[];
  shipmentLinks: EmailShipmentPurchaseLink[];
  snapshot: typeof emailReadSnapshot.$inferSelect | undefined;
  importQuestion: { reason: string; actions: KernelGapAction[] } | undefined;
  at: Date;
  operations: (typeof runOperation.$inferSelect)[];
  runs: (typeof run.$inferSelect)[];
};

const recordedMailOutcomeSchema = z.object({
  target: z.object({ entityId: z.string() }),
  mailOutcome: z.object({
    checksum: z.string(),
    judgment: mailImportOutcome,
    producer: mailOutcomeSnapshot.shape.producer.optional(),
  }),
});

function recordedMailOutcomes(
  operations: Input["operations"],
  row: NonNullable<Input["row"]>,
) {
  return operations
    .filter((operation) => operation.kind === "target_outcome")
    .sort(
      (a, b) =>
        (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0),
    )
    .flatMap((operation) => {
      const parsed = recordedMailOutcomeSchema.safeParse(operation.result);
      return parsed.success &&
        parsed.data.target.entityId === row.id &&
        parsed.data.mailOutcome.checksum === row.checksum
        ? [
            {
              operation,
              value: parsed.data.mailOutcome.judgment,
              producer: parsed.data.mailOutcome.producer,
            },
          ]
        : [];
    });
}

function latestMailOutcome(
  operations: Input["operations"],
  row: NonNullable<Input["row"]>,
) {
  return recordedMailOutcomes(operations, row)[0];
}

function currentMailOutcomeDecision(
  row: NonNullable<Input["row"]>,
  choices: ReturnType<Pure["assignments"]>,
  operation: ReturnType<typeof latestMailOutcome>,
) {
  const checksumOutcome = choices.get(`outcome:${row.checksum}`);
  const chosenOutcome = checksumOutcome ?? choices.get("outcome");
  return chosenOutcome?.kind === "set" &&
    (!checksumOutcome ||
      !operation?.operation.completedAt ||
      chosenOutcome.at >= operation.operation.completedAt)
    ? mailImportOutcome.safeParse(chosenOutcome.value)
    : null;
}

/**
 * An applied model reclassification to `unrelated` at or after the recorded
 * `target_outcome` supersedes it; a later recorded outcome still wins.
 */
function reclassifiedUnrelatedSince(
  classification: NonNullable<Input["row"]>["classification"],
  prediction: Input["predictions"][number] | undefined,
  operation: ReturnType<typeof latestMailOutcome>,
) {
  const recordedAt = operation?.operation.completedAt;
  return (
    classification === "unrelated" &&
    prediction?.classification === "unrelated" &&
    (!recordedAt || prediction.createdAt >= recordedAt)
  );
}

/**
 * The outcome of an Email a Mail import Run holds without having judged its
 * current checksum: `importing` while that Run is active; once it ended, what
 * stays settled without it (bound to a Purchase, another Run's linked or
 * unrelated judgment of this checksum, or an applied reclassification to
 * `unrelated` made since the holder was created), else `failed` unless a
 * member chose the outcome. Null when no Run holds it this way.
 */
function heldOutcome(
  holder: Input["runs"][number] | undefined,
  operation: ReturnType<typeof latestMailOutcome>,
  prediction: Input["predictions"][number] | undefined,
  { linked, decided, reclassifiedUnrelated }: Record<string, boolean>,
) {
  if (!holder || operation?.operation.runId === holder.id) return null;
  if (!holder.retiredAt && !runStatusEnded(holder.status)) return "importing";
  if (linked) return "linked";
  if (decided) return null;
  const kind = operation?.value.kind;
  if (kind === "linked" || kind === "unrelated") return kind;
  return reclassifiedUnrelated &&
    prediction &&
    prediction.createdAt >= holder.createdAt
    ? "unrelated"
    : "failed";
}

function outcomeFor(
  input: Input,
  row: NonNullable<Input["row"]>,
  c: Pure,
  choices: ReturnType<Pure["assignments"]>,
  classification: NonNullable<Input["row"]>["classification"],
  accepted: boolean,
  linked: boolean,
  prediction: Input["predictions"][number] | undefined,
) {
  const operation = latestMailOutcome(input.operations, row);
  const selectedOutcome = currentMailOutcomeDecision(row, choices, operation);
  const judgment = selectedOutcome?.success
    ? selectedOutcome.data
    : operation?.value;
  const holder = input.runs.find(
    (run) =>
      run.id === row.runId && !run.deletedAt && run.purpose === "mail_import",
  );
  const reclassifiedUnrelated =
    !selectedOutcome?.success &&
    reclassifiedUnrelatedSince(classification, prediction, operation);
  const outcomeKind = accepted
    ? "imported"
    : classification === "unrelated" && choices.has("classification")
      ? "unrelated"
      : (heldOutcome(holder, operation, prediction, {
          linked,
          decided: !!selectedOutcome?.success,
          reclassifiedUnrelated,
        }) ??
        (linked
          ? "linked"
          : judgment?.kind === "unresolved"
            ? reclassifiedUnrelated
              ? "unrelated"
              : MAIL_IMPORT_GAP_OUTCOME[
                  MAIL_IMPORT_GAP_EXECUTOR[judgment.category]
                ]
            : (judgment?.kind ??
              (classification === "unrelated"
                ? "unrelated"
                : "not_imported"))));
  const unresolved =
    judgment?.kind === "unresolved" &&
    !accepted &&
    !linked &&
    outcomeKind !== "unrelated"
      ? judgment
      : null;
  const waitingOn = resolveWaitingTarget(unresolved?.waitingOn ?? null, c);
  const missingTarget =
    outcomeKind === "waiting" &&
    unresolved?.category === "missing_evidence" &&
    !waitingOn;
  const resolvedOutcome = missingTarget ? "needs_research" : outcomeKind;
  // Cap unresolved agent retries without new evidence: after
  // MAIL_IMPORT_ATTEMPTS_PER_REVISION (2) attempts at the current checksum,
  // transition to `unresolved_exhausted` so Quality retains per-vendor-account
  // unsettled counts without feeding an infinite agent retry backlog.
  const unresolvedRunAttempts = new Set(
    recordedMailOutcomes(input.operations, row)
      .filter((entry) => entry.value.kind === "unresolved")
      .map((entry) => entry.operation.runId),
  ).size;
  const retriesExhausted =
    resolvedOutcome === "needs_research" &&
    !waitingOn &&
    (importAttemptsExhausted(row) ||
      unresolvedRunAttempts >= MAIL_IMPORT_ATTEMPTS_PER_REVISION);
  const detail = emailImportOutcomeDetail.parse({
    outcome: retriesExhausted ? "unresolved_exhausted" : resolvedOutcome,
    category: unresolved?.category ?? null,
    executor: retriesExhausted
      ? null
      : missingTarget
        ? "agent"
        : unresolved
          ? MAIL_IMPORT_GAP_EXECUTOR[unresolved.category]
          : null,
    reason:
      unresolved?.reason ??
      (judgment?.kind === "unrelated" ? judgment.reason : null),
    waitingOn,
    runId:
      holder?.shortcode ??
      (operation
        ? c.reference("run", operation.operation.runId, { format: "shortcode" })
        : null),
  });
  return {
    ...detail,
    buyerResearchComplete: operation?.producer?.kind === "agent",
  };
}

function resolveWaitingTarget(
  waiting: Extract<
    z.infer<typeof mailImportOutcome>,
    { kind: "unresolved" }
  >["waitingOn"],
  c: Pure,
) {
  const code = (
    entity: "email" | "vendor" | "purchase" | "financialAccount",
    id: string | null,
  ) => (id ? c.reference(entity, id, { format: "shortcode" }) : null);
  return !waiting
    ? null
    : waiting.kind === "email"
      ? (() => {
          const id = code("email", waiting.emailId);
          return id ? { kind: "email", emailId: id } : null;
        })()
      : waiting.kind === "order"
        ? {
            kind: "order",
            orderId: waiting.orderId,
            vendorId: code("vendor", waiting.vendorId),
          }
        : waiting.kind === "payment"
          ? {
              ...waiting,
              vendorId: code("vendor", waiting.vendorId),
              accountId: code("financialAccount", waiting.accountId),
            }
          : waiting.kind === "purchase"
            ? (() => {
                const id = code("purchase", waiting.purchaseId);
                return id ? { kind: "purchase", purchaseId: id } : null;
              })()
            : { ...waiting, vendorId: code("vendor", waiting.vendorId) };
}

function waitingEvidence(
  waiting: NonNullable<ReturnType<typeof outcomeFor>["waitingOn"]>,
): string {
  switch (waiting.kind) {
    case "email":
      return `Email ${waiting.emailId} to be imported or linked`;
    case "order":
      return `an accepted source for order ${waiting.orderId}`;
    case "payment":
      return `a posted ${waiting.currency} payment of ${waiting.amountMinor} minor units near ${waiting.on}${waiting.accountId ? ` on ${waiting.accountId}` : ""}`;
    case "purchase":
      return `a new accepted source or allocation for Purchase ${waiting.purchaseId}`;
    case "receipt":
      return `an accepted receipt of ${waiting.totalMinor} minor units dated ${waiting.on}${waiting.vendorId ? ` for Vendor ${waiting.vendorId}` : ""}`;
  }
}

/**
 * A recovery choice for an Email an ended Mail import still holds without an
 * outcome, decided on the scope subject `emailState:<emailId>` at field
 * `importRecovery:<checksum>`. It names the holding Run, so it never acts on
 * a later Run's hold or a new evidence revision.
 */
const importRecoveryChoice = z.strictObject({
  action: z.enum(["readmit", "skip"]),
  run: z.string(),
});
const importRecoverySubject = (emailId: string) => `emailState:${emailId}`;
const importRecoveryField = (checksum: string) => `importRecovery:${checksum}`;
/** A chosen readmission: the publication releases the Email and restarts its admission count. */
const IMPORT_READMIT_COHORT = "email:import-readmit";
/** A transient end with admissions left: the publication releases the Email. */
const IMPORT_RETRY_COHORT = "email:import-retry";
const RECOVERY_RUN_PREFIX = "run:";

type ImportRecovery =
  | { kind: "skip" }
  | {
      kind: "readmit";
      holder: Input["runs"][number];
      resetAttempts: boolean;
    }
  | { kind: "offer"; holder: Input["runs"][number] };

/**
 * An unchanged checksum with an automatic admission left. A recheck Run's
 * revision (`<checksum>:<revision>`) waits for its next revision instead.
 */
const automaticAdmissionLeft = (row: NonNullable<Input["row"]>) =>
  !row.importAttempts ||
  (row.importAttempts.revision === row.checksum &&
    !importAttemptsExhausted(row));

/**
 * How a `failed` import recovers: the recovery choice on the holding Run, else
 * a transient end (a lost connection, a busy write gate, a runner crash) with
 * an admission left returns the Email to discovery by itself, else Pi or a
 * member is offered both choices.
 */
function importRecoveryFor(
  input: Input,
  row: NonNullable<Input["row"]>,
  outcome: ReturnType<typeof outcomeFor>,
  c: Pure,
): ImportRecovery | null {
  if (outcome.outcome !== "failed") return null;
  const holder = input.runs.find((held) => held.id === row.runId);
  // Only an ended Run's open hold can return to discovery, including an Email
  // it still holds as `pending` (re-observed, or never taken up before the
  // Run ended) or `completed` with no outcome to show for it.
  if (
    !holder ||
    !runStatusEnded(holder.status) ||
    (row.status !== "unsettled" &&
      row.status !== "researching" &&
      row.status !== "pending" &&
      row.status !== "completed")
  )
    return null;
  const chosen = importRecoveryChoice.safeParse(
    c
      .assignments(importRecoverySubject(row.id))
      .get(importRecoveryField(row.checksum))?.value,
  );
  if (chosen.success && chosen.data.run === holder.shortcode)
    return chosen.data.action === "skip"
      ? { kind: "skip" }
      : { kind: "readmit", holder, resetAttempts: true };
  return mailRunEndedTransiently(holder) && automaticAdmissionLeft(row)
    ? { kind: "readmit", holder, resetAttempts: false }
    : { kind: "offer", holder };
}

const importRecoveryActions = (
  row: NonNullable<Input["row"]>,
  holder: Input["runs"][number],
): KernelGapAction[] =>
  (
    [
      ["readmit", "Return this Email to mail import"],
      ["skip", "Leave this Email unimported"],
    ] as const
  ).map(([action, label]) => ({
    channel: "assignment",
    kind: "set",
    subject: importRecoverySubject(row.id),
    field: importRecoveryField(row.checksum),
    value: { action, run: holder.shortcode },
    label,
  }));

function publishImportGap(
  input: Input,
  row: NonNullable<Input["row"]>,
  outcome: ReturnType<typeof outcomeFor>,
  classification: NonNullable<Input["row"]>["classification"],
  currentPurchaseEvidence: boolean,
  recovery: ImportRecovery | null,
  c: Pure,
) {
  if (row.status === "excluded" || row.status === "deleted") return;
  const since = input.snapshot?.relationshipFactsComputedAt ?? row.createdAt;
  const options = { since, cohort: "email:import-gap" };
  const owner = input.runs.find(({ shortcode }) => shortcode === outcome.runId);
  const live =
    owner &&
    !owner.retiredAt &&
    !owner.deletedAt &&
    !runStatusEnded(owner.status);
  if (
    outcome.outcome !== "waiting" &&
    (outcome.outcome === "needs_research" ||
      outcome.outcome === "needs_member") &&
    outcome.waitingOn &&
    outcome.category !== "transient_failure"
  ) {
    c.gap.evidence(
      waitingEvidence(outcome.waitingOn),
      sourceActor("the Email"),
      { cause: "emailState.waiting-evidence", since },
    );
    return;
  }
  if (outcome.outcome === "waiting") {
    if (
      live &&
      (outcome.category === "source_held" ||
        outcome.category === "transient_failure")
    ) {
      c.gap.evidence(
        `Mail import Run ${owner.shortcode} to end`,
        sourceActor("the Email"),
        { cause: "emailState.mail-import-run-end", since },
      );
    } else if (outcome.waitingOn && outcome.category !== "transient_failure") {
      c.gap.evidence(
        waitingEvidence(outcome.waitingOn),
        sourceActor("the Email"),
        { cause: "emailState.waiting-evidence", since },
      );
    } else if (outcome.category === "transient_failure") {
      const eligibleAt = owner?.endedAt ?? since;
      c.gap.evidence(
        `the next mail admission retry, eligible since ${eligibleAt.toISOString()}`,
        sourceActor("the Email"),
        { cause: "emailState.next-mail-admission-retry-eligible-since", since },
      );
    } else if (outcome.category === "source_held") {
      c.gap.evidence(
        "the next admission of this Email after its import Run ends",
        sourceActor("the Email"),
        {
          cause: "emailState.next-admission-email-after-import-run-ends",
          since,
        },
      );
    }
    return;
  }
  if (outcome.outcome === "failed") {
    if (recovery?.kind === "skip") return;
    if (recovery?.kind === "readmit") {
      // The publication releases the Email (`publishGaps`); its admission
      // then wakes this scope with the new holder.
      c.gap.evidence(
        "the next mail admission of this Email",
        sourceActor("the Email"),
        {
          cause: "emailState.next-mail-admission-after-recovery",
          since,
          cohort: recovery.resetAttempts
            ? IMPORT_READMIT_COHORT
            : IMPORT_RETRY_COHORT,
          relatedSubjects: [`${RECOVERY_RUN_PREFIX}${recovery.holder.id}`],
        },
      );
      return;
    }
    c.gap.agent("Recover the mail import that ended without an Email outcome", {
      cause: "emailState.recover-mail-import-ended-without-email-outcome",
      ...options,
      ...(recovery?.kind === "offer" && {
        actions: importRecoveryActions(row, recovery.holder),
      }),
    });
  } else if (
    (outcome.outcome === "needs_research" ||
      outcome.outcome === "needs_member") &&
    !input.importQuestion
  ) {
    c.gap.agent("Unresolved mail import", {
      cause: "emailState.unresolved-mail-import",
      ...options,
    });
  } else if (
    outcome.outcome === "not_imported" &&
    classification === "related"
  ) {
    if (
      row.executionPolicy === "import" &&
      row.orderMailId &&
      !row.runId &&
      !row.importAttempts
    ) {
      c.gap.evidence(
        "the next import admission for this retained Email",
        sourceActor("the Email"),
        { cause: "emailState.next-import-admission-retained-email", since },
      );
    } else {
      c.gap.agent("Find the import evidence for this related Email", {
        cause: "emailState.find-import-evidence-related-email",
        ...options,
      });
    }
  } else if (
    classification === "uncertain" &&
    !currentPurchaseEvidence &&
    !input.importQuestion &&
    outcome.outcome === "not_imported"
  ) {
    c.gap.evidence("whether this Email is relevant", "agent", {
      cause: "emailState.whether-email-relevant",
      since,
    });
  }
}

function publishImportQuestion(
  input: Input,
  row: NonNullable<Input["row"]>,
  outcome: ReturnType<typeof outcomeFor>,
  c: Pure,
) {
  const question = input.importQuestion;
  if (
    question &&
    (outcome.outcome === "needs_research" || outcome.outcome === "needs_member")
  ) {
    const since = input.snapshot?.relationshipFactsComputedAt ?? row.createdAt;
    if (question.reason === EMAIL_IMPORT_RESEARCH) {
      if (!outcome.waitingOn || outcome.category === "transient_failure")
        c.gap.agent(question.reason, {
          cause: "emailState.import-research",
          since,
          cohort: "email:import-gap",
        });
    } else if (
      question.reason.startsWith(PURCHASER_QUESTION_REASON) &&
      !outcome.buyerResearchComplete &&
      question.actions.length &&
      !offersStandingFact(question.actions)
    ) {
      c.gap.agent(question.reason, {
        cause: "emailState.purchaser-research",
        since,
        cohort: "email:import-gap",
        actions: question.actions,
      });
    } else {
      const [first, ...rest] = question.actions;
      if (first)
        c.gap.hold(question.reason, {
          cause: "emailState.import-question",
          holdKind: "identity_ambiguity",
          since,
          actions: [first, ...rest],
        });
      else
        c.gap.evidence(
          question.reason === PURCHASE_LINK_QUESTION_REASON
            ? "a retained order or matching Purchase that identifies this Email’s Purchase"
            : "retained order evidence identifying the member who bought this order",
          sourceActor("the Email"),
          {
            cause:
              "emailState.reason-p-u-r-c-h-s-e-l-i-n-k-q-u-e-s-t-i-o-n-r-e-s-o",
            since,
          },
        );
    }
  }
}

function findAcceptedPurchaseOwner(
  owners: Input["owners"],
  binding: Binding | undefined,
) {
  if (!binding) return undefined;
  const scopeKey =
    binding.scope.kind === "purchaseEvent" && binding.basis === "baseline"
      ? binding.scope.key
      : binding.eventKey;
  const matches = (value: Input["owners"][number], allowMerged: boolean) =>
    value.entity === "purchase" &&
    (allowMerged || !value.mergedAt) &&
    !value.rejectedAt &&
    value.scopeKind === "purchaseEvent" &&
    value.scopeKey === scopeKey;
  // Align with accepted-order-read.ts: a merged baseline remains owned by its
  // original scope when no active RecordKey exists for that scopeKey.
  return (
    owners.find((value) => matches(value, false)) ??
    (binding.basis === "baseline"
      ? owners.find((value) => matches(value, true))
      : undefined)
  );
}

function applyShipmentOrderLinks(
  input: Input,
  row: NonNullable<Input["row"]>,
  activeLinks: readonly Input["links"][number][],
  denied: ReadonlySet<string>,
  facts: readonly ReturnType<typeof emailPurchaseFact.parse>[],
  add: (
    purchaseId: string,
    kind: "accepted" | "linked" | "dismissed" | "distinct" | "suggested",
    eventId: string | null,
    checksum: string | null,
    proposer?: EmailLinkProposer | null,
    decisionId?: string,
  ) => void,
  c: Pure,
): Set<string> {
  const deniedPurchases = new Set(
    activeLinks
      .filter(
        (link) => link.decision === "dismissed" || link.decision === "distinct",
      )
      .map(
        (link) => c.reference("purchase", link.purchaseId) ?? link.purchaseId,
      ),
  );
  const shipmentLinkedPurchases = new Set<string>();
  for (const shipmentLink of input.shipmentLinks) {
    const resolved =
      c.reference("purchase", shipmentLink.purchaseId) ??
      shipmentLink.purchaseId;
    if (
      denied.has(`null:${resolved}`) ||
      deniedPurchases.has(resolved) ||
      shipmentLinkedPurchases.has(resolved)
    )
      continue;
    shipmentLinkedPurchases.add(resolved);
    if (
      !facts.some(
        (fact) =>
          (fact.kind === "accepted" || fact.kind === "linked") &&
          fact.purchaseId === resolved,
      )
    ) {
      add(shipmentLink.purchaseId, "linked", null, row.checksum, "heuristic");
    }
  }
  return shipmentLinkedPurchases;
}

function publishOrderLinks(
  input: Input,
  row: NonNullable<Input["row"]>,
  c: Pure,
) {
  const subject = recordSubject("email", row.id);
  const facts: ReturnType<typeof emailPurchaseFact.parse>[] = [];
  const add = (
    purchaseId: string,
    kind: "accepted" | "linked" | "dismissed" | "distinct" | "suggested",
    eventId: string | null,
    checksum: string | null,
    /**
     * Who proposed it. A reviewed link keeps its stored proposer: a Member
     * session's or Pi's link reads `agent`, never a member decision.
     */
    proposer?: EmailLinkProposer | null,
    decisionId?: string,
  ) => {
    const target = input.purchases.find(
      (value) =>
        value.id === c.reference("purchase", purchaseId) && !value.deletedAt,
    );
    const accountPartyId =
      input.accounts.find(
        (value) => value.id === target?.vendorAccountId && !value.deletedAt,
      )?.ledgerPartyId ?? null;
    if (
      !target ||
      !target.vendorId ||
      !purchaseOwnerMatchesParty({
        purchaserOverrideId: target.purchaserOverrideId,
        accountPartyId,
        partyId: row.ledgerPartyId,
      })
    )
      return;
    facts.push(
      emailPurchaseFact.parse({
        purchaseId: target.id,
        purchaseShortcode: target.shortcode,
        vendorId: target.vendorId,
        eventId,
        decisionId,
        kind,
        changed: checksum !== null && checksum !== row.checksum,
        proposedBy:
          proposer !== undefined
            ? proposer
            : kind === "accepted"
              ? "import"
              : kind === "suggested"
                ? "heuristic"
                : "member",
      }),
    );
  };
  for (const observation of input.observations) {
    const binding = effectiveBindings(input.bindings).find(
      (value) => value.fact.id === observation.id,
    );
    const id = findAcceptedPurchaseOwner(input.owners, binding)?.entityId;
    if (id) add(id, "accepted", null, observation.checksum);
  }
  const activeLinks = input.links.filter((link) => link.active);
  const denied = new Set(
    activeLinks
      .filter(
        (link) => link.decision === "dismissed" || link.decision === "distinct",
      )
      .map((link) => `${link.eventId}:${link.purchaseId}`),
  );
  for (const link of activeLinks)
    add(
      link.purchaseId,
      link.decision,
      link.eventId,
      link.evidenceChecksum,
      link.proposedBy,
      link.id,
    );
  const originalEvents = new Set(
    input.events
      .filter(
        (event) => event.orderMailId === row.orderMailId && !event.supersededAt,
      )
      .map((event) => event.id),
  );
  const occupied = new Set(
    activeLinks.flatMap((link) =>
      link.decision === "linked" ? [link.eventId] : [],
    ),
  );
  for (const held of c.existingBindings()) {
    if (held.fact.kind !== emailLinkEventEvidence.kind) continue;
    const [target, checksum] = held.eventKey.split(":");
    if (
      !target ||
      checksum !== row.checksum ||
      !originalEvents.has(held.fact.id) ||
      occupied.has(held.fact.id) ||
      denied.has(`${held.fact.id}:${c.reference("purchase", target)}`) ||
      denied.has(`null:${c.reference("purchase", target)}`)
    )
      continue;
    c.bind(held.fact, held.eventKey);
    occupied.add(held.fact.id);
    add(target, "linked", held.fact.id, checksum, "heuristic");
  }
  // A standing answer can choose only a candidate this original independently proves.
  const groupTargets = new Map<string, string>();
  const aliases = [...input.standingLinks].sort(
    (left, right) =>
      right.at.getTime() - left.at.getTime() || right.id.localeCompare(left.id),
  );
  for (const [eventId, group] of input.groups) {
    const alias = aliases.find(
      (choice) => choice.subject === group && choice.field === "purchaseId",
    );
    const value = z
      .object({ purchaseId: z.string(), decision: z.literal("linked") })
      .safeParse(alias?.value);
    if (alias?.kind === "set" && alias.actorKind === "member" && value.success)
      groupTargets.set(
        eventId,
        c.reference("purchase", value.data.purchaseId) ?? value.data.purchaseId,
      );
    for (const choice of aliases.filter(
      (row) => row.subject === group && row.field?.startsWith("distinct:"),
    )) {
      if (
        choice.kind !== "set" ||
        choice.actorKind !== "member" ||
        !choice.field
      )
        continue;
      const target = choice.field.slice("distinct:".length);
      denied.add(`${eventId}:${c.reference("purchase", target) ?? target}`);
    }
  }
  const shipmentLinkedPurchases = applyShipmentOrderLinks(
    input,
    row,
    activeLinks,
    denied,
    facts,
    add,
    c,
  );
  const linkOptions = new Map<string, KernelGapAction[]>();
  for (const candidate of input.suggestions) {
    if (
      denied.has(`${candidate.eventId}:${candidate.purchaseId}`) ||
      denied.has(`null:${candidate.purchaseId}`) ||
      c.decision("rejection", `emailEvent:${candidate.eventId}`)?.kind ===
        "reject"
    )
      continue;
    if (shipmentLinkedPurchases.has(candidate.purchaseId)) continue;
    const target = input.purchases.find(
      (purchase) => purchase.id === candidate.purchaseId,
    );
    const group =
      target &&
      emailLinkGroup(row.ledgerPartyId, target.vendorId, target.orderId);
    if (
      row.checksum &&
      !occupied.has(candidate.eventId) &&
      (candidate.automatic ||
        (group &&
          group === input.groups.get(candidate.eventId) &&
          groupTargets.get(candidate.eventId) === candidate.purchaseId))
    ) {
      c.bind(
        { kind: emailLinkEventEvidence.kind, id: candidate.eventId },
        `${candidate.purchaseId}:${row.checksum}`,
      );
      occupied.add(candidate.eventId);
      add(
        candidate.purchaseId,
        "linked",
        candidate.eventId,
        row.checksum,
        "heuristic",
      );
      continue;
    }
    add(
      candidate.purchaseId,
      "suggested",
      candidate.eventId,
      row.checksum,
      "heuristic",
    );
    if (!target || !row.checksum || occupied.has(candidate.eventId)) continue;
    const scoped = linkOptions.get(candidate.eventId) ?? [];
    for (const decision of ["linked", "distinct"] as const) {
      scoped.push({
        channel: "assignment",
        kind: "set",
        subject,
        field: "emailPurchaseLink",
        value: {
          purchaseId: target.shortcode,
          expectedChecksum: row.checksum,
          choiceBasis: emailPurchaseChoiceBasis({
            emailId: row.id,
            purchaseId: target.id,
            eventId: candidate.eventId,
            frontier: facts,
          }),
          decision,
        },
        label:
          decision === "linked"
            ? `Link to ${target.shortcode}`
            : `Mark distinct from ${target.shortcode}`,
      });
    }
    linkOptions.set(candidate.eventId, scoped);
  }
  for (const eventId of occupied) {
    if (eventId) linkOptions.delete(eventId);
  }
  if (
    row.status !== emailStatus.enum.excluded &&
    !facts.some((fact) => fact.kind === "accepted")
  ) {
    const actions = [...linkOptions.values()].flat();
    const [first, ...rest] = actions;
    if (first) {
      c.gap.hold(PURCHASE_LINK_QUESTION_REASON, {
        cause: "emailState.purchase-link-question",
        holdKind: "identity_ambiguity",
        since: row.createdAt,
        actions: [first, ...rest],
      });
    }
  }
  return {
    facts,
    linkOptions,
  };
}

async function scopedPurchaserQuestionActions(
  scoped: ScopeReads,
  shortcode: string,
  from: string | null,
) {
  const sender = senderAddress(from);
  const domain = sender ? distinctSenderDomain(sender) : null;
  const members = await scoped.lookup(ledgerParty, purchaserMembers, [
    "member",
  ]);
  await scoped.rows(
    user,
    members.flatMap(({ userId }) => (userId ? [userId] : [])),
  );
  const actions = await scoped.prepare(
    [
      {
        index: purchaserSender,
        values: [sender, domain].filter(
          (value): value is string => value !== null,
        ),
      },
    ],
    (db) =>
      purchaserQuestionActions(db, [shortcode], async (keys) => {
        await scoped.prepare(
          [{ index: standingPurchasers, values: keys }],
          async () => {},
        );
      }),
  );
  return actions.get(shortcode) ?? [];
}

const emailsOf = (where: SQL) => sql`
  SELECT mail.id::text AS key FROM "Email" mail WHERE ${where}`;
/** Emails whose original carries one of the order mail events `ids`. */
const emailsOfEvents = (ids: readonly string[]) => sql`
  SELECT mail.id::text AS key FROM "OrderMailEvent" event
  JOIN "Email" mail ON mail."orderMailId" = event."orderMailId"
  WHERE event.id = ANY(${uuidArrayParam(ids)})`;
const ownEmailIds = (ids: readonly string[]) =>
  valuesAsScopeKeys(uuidValues(ids));

/** Emails whose original carries an order mail event matching `where`. */
const emailsOfEventsWhere = (where: SQL) => sql`
  SELECT mail.id::text AS key FROM "OrderMailEvent" event
  JOIN "Email" mail ON mail."orderMailId" = event."orderMailId"
  WHERE ${where}`;

/** `<vendor uuid>:<YYYY-MM-DD>`, a `purchase.vendorDate` value. */
const VENDOR_DATE = /^[0-9a-f-]{36}:\d{4}-\d{2}-\d{2}$/iu;

/**
 * Emails whose amount-and-date suggestions can include a Purchase of one of
 * the `("vendorId", date)` rows: the Vendor's originals received within the
 * suggestion window of that date. The amount is left out: a changed total
 * raises no key of its prior value.
 */
const suggestingEmails = (purchases: SQL) => sql`
  SELECT mail.id::text AS key FROM (${purchases}) suggested
  JOIN "OrderMail" original ON original."vendorId" = suggested."vendorId"
  JOIN "Email" mail ON mail."orderMailId" = original.id
  WHERE mail."receivedAt" IS NOT NULL AND suggested.date IS NOT NULL
    AND ${sql.raw(householdDaySqlText(`mail."receivedAt"`))} BETWEEN suggested.date - ${sql.raw(String(SUGGESTION_WINDOW_DAYS + 1))}::integer
      AND suggested.date + ${sql.raw(String(SUGGESTION_WINDOW_DAYS + 1))}::integer`;

/**
 * Emails whose link decisions, or whose order events' decisions and automatic
 * bindings, name one of `tokens` (Entity ids or shortcodes). A link subject
 * also reaches the Emails whose order events its own link decisions name.
 */
const emailsNamingTokens = (tokens: SQL) => sql`
  WITH named AS (${tokens}),
  subjects AS (
    SELECT DISTINCT choice.subject FROM "Decision" choice
    WHERE (starts_with(choice.subject, 'email:') OR starts_with(choice.subject, 'emailEvent:'))
      AND (choice.value #>> '{}' IN (SELECT * FROM named)
        OR choice.value->>'purchaseId' IN (SELECT * FROM named)
        OR (starts_with(choice.field, 'link:') AND split_part(choice.field, ':', 2) IN (SELECT * FROM named)))
  )
  SELECT substr(subject, length('email:') + 1) AS key FROM subjects WHERE starts_with(subject, 'email:')
  UNION
  ${emailsOfEventsWhere(sql`event.id::text IN (
    SELECT substr(subject, length('emailEvent:') + 1) FROM subjects WHERE starts_with(subject, 'emailEvent:')
    UNION
    SELECT linked.value->>'eventId' FROM "Decision" linked
    WHERE linked.subject IN (SELECT subject FROM subjects) AND linked.field LIKE 'link:%'
    UNION
    SELECT bound."factId" FROM "EvidenceBinding" bound
    WHERE bound."factKind" = ${emailLinkEventEvidence.kind}
      AND split_part(bound."eventKey", ':', 1) IN (SELECT * FROM named))`)}`;

/**
 * Emails that can name one of the Purchases `purchases` (a `SELECT` of ids):
 * through an order observation, a bound purchaseEvent scope that owns it, a
 * link decision or automatic binding naming it or an Entity merged into it,
 * an order event of its order id, or an amount-and-date suggestion.
 */
const emailsNamingPurchases = (purchases: SQL) => sql`
  WITH target_ids AS MATERIALIZED (${purchases}),
  named_purchase AS (
    SELECT held.id, held."vendorId", held."orderId", held.date
    FROM "Purchase" held WHERE held.id IN (SELECT id FROM target_ids)
  ),
  owner AS (
    SELECT rk."scopeKey" FROM "RecordKey" rk
    WHERE rk."scopeKind" = 'purchaseEvent' AND rk.entity = ${sqlEnumConstant(entitySchema, "purchase")}
      AND rk."entityId" IN (SELECT id FROM target_ids)
      AND rk."mergedAt" IS NULL
  ),
  bound AS (
    SELECT binding."factId" FROM "EvidenceBinding" binding
    WHERE binding."factKind" = 'orderObservation'
      AND ((binding."scopeKind" = 'purchaseEvent' AND binding."scopeKey" IN (SELECT "scopeKey" FROM owner))
        OR binding."eventKey" IN (SELECT "scopeKey" FROM owner))
  )
  SELECT observation."emailId"::text AS key FROM "SourceOrderObservation" observation
  WHERE observation."emailId" IS NOT NULL
    AND (observation."purchaseId" IN (SELECT id FROM target_ids)
      OR observation.id::text IN (SELECT "factId" FROM bound))
  UNION
  (${emailsNamingTokens(sql`
    SELECT entity.id::text FROM "Entity" entity
    WHERE entity.id IN (SELECT id FROM target_ids) OR entity."mergedIntoId" IN (SELECT id FROM target_ids)
    UNION
    SELECT entity.shortcode FROM "Entity" entity
    WHERE (entity.id IN (SELECT id FROM target_ids) OR entity."mergedIntoId" IN (SELECT id FROM target_ids))
      AND entity.shortcode IS NOT NULL`)})
  UNION
  ${emailsOfEventsWhere(sql`event."orderId" IN (SELECT "orderId" FROM named_purchase WHERE "orderId" IS NOT NULL)`)}
  UNION
  ${suggestingEmails(sql`SELECT "vendorId", date FROM named_purchase`)}
  UNION
  SELECT capture."emailId"::text AS key
  FROM "Shipment" s
  JOIN "ShipmentObservation" ob ON ob."shipmentId" = s.id
  JOIN "ShipmentObservationCapture" occ ON occ."observationId" = ob.id
  JOIN "ShipmentSourceCapture" capture ON capture.id = occ."captureId"
  WHERE s."purchaseId" IN (SELECT id FROM target_ids)
    AND capture."emailId" IS NOT NULL
  UNION
  SELECT capture."emailId"::text AS key
  FROM "Shipment" s
  JOIN "ShipmentObservation" ob ON ob."shipmentId" = s.id
  JOIN "ShipmentSourceCapture" capture ON capture.id = ob."sourceCaptureId"
  WHERE s."purchaseId" IN (SELECT id FROM target_ids)
    AND capture."emailId" IS NOT NULL
  UNION
  SELECT email_ship."emailId"::text AS key
  FROM (
    SELECT ob."shipmentId"
    FROM "ShopOrder" so
    JOIN "ShipmentSourceCapture" ssc ON ssc."shopOrderId" = so.id
    JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
    JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
    WHERE so."linkedPurchaseId" IN (SELECT id FROM target_ids)
    UNION
    SELECT ob."shipmentId"
    FROM "ShopOrder" so
    JOIN "ShipmentSourceCapture" ssc ON ssc."shopOrderId" = so.id
    JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
    WHERE so."linkedPurchaseId" IN (SELECT id FROM target_ids)
  ) shop_ship
  JOIN (
    SELECT ob."shipmentId", ssc."emailId"
    FROM "ShipmentObservation" ob
    JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
    JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
    WHERE ssc."emailId" IS NOT NULL
    UNION
    SELECT ob."shipmentId", ssc."emailId"
    FROM "ShipmentObservation" ob
    JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
    WHERE ssc."emailId" IS NOT NULL
  ) email_ship ON email_ship."shipmentId" = shop_ship."shipmentId"`;

/**
 * An emailState scope is keyed by its Email id and reads its own Email,
 * predictions, observations, outcomes, original, run and ledger party, plus
 * the shared purchase and identity projections its link choices reach.
 */
const emailStateDependents: Dependents = {
  rules: [
    {
      family: "row:Email:",
      alsoFamilies: [
        "row:EmailReadSnapshot:",
        `index:${emailPredictions.name}:`,
        `index:${emailOrderObservations.name}:`,
        `index:${emailOutcomes.name}:`,
        "decision:email:",
      ],
      scopes: ownEmailIds,
    },
    rowRule(
      "row:EmailClassificationObservation:",
      (ids) =>
        sql`SELECT prediction."emailId"::text AS key FROM "EmailClassificationObservation" prediction
        WHERE prediction.id = ANY(${uuidArrayParam(ids)})`,
    ),
    rowRule(
      "row:SourceOrderObservation:",
      (ids) =>
        sql`SELECT observation."emailId"::text AS key FROM "SourceOrderObservation" observation
        WHERE observation.id = ANY(${uuidArrayParam(ids)}) AND observation."emailId" IS NOT NULL`,
    ),
    rowRule("row:OrderMail:", (ids) =>
      emailsOf(sql`mail."orderMailId" = ANY(${uuidArrayParam(ids)})`),
    ),
    rowRule(`index:${originalEvents.name}:`, (ids) =>
      emailsOf(sql`mail."orderMailId" = ANY(${uuidArrayParam(ids)})`),
    ),
    rowRule("row:LedgerParty:", (ids) =>
      emailsOf(sql`mail."ledgerPartyId" = ANY(${uuidArrayParam(ids)})`),
    ),
    rowRule(
      "row:Run:",
      (ids) => sql`
        ${emailsOf(sql`mail."runId" = ANY(${uuidArrayParam(ids)})`)}
        UNION
        SELECT operation.result #>> '{target,entityId}' FROM "RunOperation" operation
        WHERE operation."runId" = ANY(${uuidArrayParam(ids)})
          AND operation.kind = 'target_outcome' AND operation.result->'mailOutcome' IS NOT NULL`,
    ),
    {
      ...rowRule("row:OrderMailEvent:", emailsOfEvents),
      alsoFamilies: [
        "decision:emailEvent:",
        `index:${eventLinkDecisions.name}:`,
      ],
    },
    // Bindings of this Email's order observations and order events, whoever
    // owns them, and the purchaseEvent scopes that own them.
    {
      family: `binding:fact:${orderEvidence.kind}:`,
      scopes: (ids) => sql`
        SELECT observation."emailId"::text AS key FROM "SourceOrderObservation" observation
        WHERE observation.id = ANY(${uuidArrayParam(uuidValues(ids))}) AND observation."emailId" IS NOT NULL`,
    },
    {
      family: `binding:fact:${emailLinkEventEvidence.kind}:`,
      scopes: (ids) => emailsOfEvents(uuidValues(ids)),
    },
    {
      family: "owned:purchaseEvent:",
      scopes: (keys) => sql`
        SELECT observation."emailId"::text AS key FROM "EvidenceBinding" bound
        JOIN "SourceOrderObservation" observation
          ON bound."factKind" = ${orderEvidence.kind} AND observation.id::text = bound."factId"
        WHERE observation."emailId" IS NOT NULL
          AND (bound."eventKey" = ANY(${textArrayParam(keys)})
            OR (bound."scopeKind" = 'purchaseEvent' AND bound."scopeKey" = ANY(${textArrayParam(keys)})))`,
    },
    // Another Email's link decision naming one of this Email's order events.
    rowRule(
      "decision:email:",
      (ids) => sql`
        ${ownEmailIds(ids)}
        UNION
        ${emailsOfEventsWhere(sql`event.id::text IN (
          SELECT linked.value->>'eventId' FROM "Decision" linked
          WHERE linked.subject = ANY(${textArrayParam(ids.map((id) => `email:${id}`))})
            AND linked.field LIKE 'link:%')`)}`,
    ),
    rowRule("row:Purchase:", (ids) =>
      emailsNamingPurchases(sql`SELECT unnest(${uuidArrayParam(ids)}) AS id`),
    ),
    rowRule("row:VendorAccount:", (ids) =>
      emailsNamingPurchases(
        sql`SELECT held.id AS id FROM "Purchase" held WHERE held."vendorAccountId" = ANY(${uuidArrayParam(ids)})`,
      ),
    ),
    rowRule(
      "row:Shipment:",
      (ids) => sql`
        SELECT capture."emailId"::text AS key
        FROM "ShipmentObservation" observation
        JOIN "ShipmentObservationCapture" occ ON occ."observationId" = observation.id
        JOIN "ShipmentSourceCapture" capture ON capture.id = occ."captureId"
        WHERE observation."shipmentId" = ANY(${uuidArrayParam(ids)})
          AND capture."emailId" IS NOT NULL
        UNION
        SELECT capture."emailId"::text AS key
        FROM "ShipmentObservation" observation
        JOIN "ShipmentSourceCapture" capture ON capture.id = observation."sourceCaptureId"
        WHERE observation."shipmentId" = ANY(${uuidArrayParam(ids)})
          AND capture."emailId" IS NOT NULL`,
    ),
    rowRule(
      "row:ShopOrder:",
      (ids) => sql`
        SELECT email_ship."emailId"::text AS key
        FROM (
          SELECT ob."shipmentId"
          FROM "ShipmentSourceCapture" ssc
          JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
          JOIN "ShipmentObservation" ob ON ob.id = soc."observationId"
          WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(ids)})
          UNION
          SELECT ob."shipmentId"
          FROM "ShipmentSourceCapture" ssc
          JOIN "ShipmentObservation" ob ON ob."sourceCaptureId" = ssc.id
          WHERE ssc."shopOrderId" = ANY(${uuidArrayParam(ids)})
        ) shop_ship
        JOIN (
          SELECT ob."shipmentId", ssc."emailId"
          FROM "ShipmentObservation" ob
          JOIN "ShipmentObservationCapture" soc ON soc."observationId" = ob.id
          JOIN "ShipmentSourceCapture" ssc ON ssc.id = soc."captureId"
          WHERE ssc."emailId" IS NOT NULL
          UNION
          SELECT ob."shipmentId", ssc."emailId"
          FROM "ShipmentObservation" ob
          JOIN "ShipmentSourceCapture" ssc ON ssc.id = ob."sourceCaptureId"
          WHERE ssc."emailId" IS NOT NULL
        ) email_ship ON email_ship."shipmentId" = shop_ship."shipmentId"`,
    ),
    {
      family: `index:${orderPurchaseCandidates.name}:`,
      scopes: (orders) =>
        emailsOfEventsWhere(
          sql`event."orderId" = ANY(${textArrayParam(orders)})`,
        ),
    },
    rowRule(
      `index:${vendorPurchaseCandidates.name}:`,
      (vendors) => sql`
        SELECT mail.id::text AS key FROM "OrderMail" original
        JOIN "Email" mail ON mail."orderMailId" = original.id
        WHERE original."vendorId" = ANY(${uuidArrayParam(vendors)})
          AND EXISTS (
            SELECT 1 FROM "OrderMailEvent" event WHERE event."orderMailId" = original.id
              AND event."supersededAt" IS NULL AND event.amount IS NOT NULL)`,
    ),
    // A Purchase whose Vendor or date moved stops matching the Emails it
    // suggested under its prior Vendor and date.
    {
      family: `index:${vendorPurchases.name}:`,
      scopes: (values) =>
        suggestingEmails(
          sql`SELECT substr(value, 1, 36)::uuid AS "vendorId", substr(value, 38)::date AS date
            FROM unnest(${textArrayParam(values.filter((value) => VENDOR_DATE.test(value)))}) AS value`,
        ),
    },
    // A standing link answer for a party, Vendor and order group.
    {
      family: `index:${emailLinkGroups.name}:`,
      scopes: (groups) => sql`
        SELECT mail.id::text AS key FROM unnest(${textArrayParam(groups)}) AS grouped(subject)
        JOIN "Email" mail ON mail."ledgerPartyId"::text = split_part(substr(grouped.subject, length('emailLinkGroup:') + 1), '/', 1)
        JOIN "OrderMail" original ON original.id = mail."orderMailId"
          AND original."vendorId"::text = split_part(substr(grouped.subject, length('emailLinkGroup:') + 1), '/', 2)`,
    },
    // A standing purchaser for a party and Vendor reaches only the party's
    // Emails with a purchaser outcome: its recorded group names the pair (the
    // outcome-group lookup and the import question reason), or, with no
    // recorded group, the question proves the pair from an original whose
    // Vendor is unset or that Vendor (`purchaserQuestionActions`). The
    // outcome filter matches `RunOperation_mail_purchaser_outcome_idx`.
    {
      family: `index:${standingPurchasers.name}:`,
      scopes: (values) => sql`
        SELECT DISTINCT mail.id::text AS key
        FROM unnest(${textArrayParam(values)}) AS changed(value)
        CROSS JOIN "RunOperation" op
        JOIN "Email" mail ON mail.id = CASE
          WHEN pg_input_is_valid(op.result #>> '{target,entityId}', 'uuid')
          THEN (op.result #>> '{target,entityId}')::uuid END
        WHERE op.kind = 'target_outcome'
          AND (op.result #> '{mailOutcome,purchaserGroup}' IS NOT NULL
            OR op.result #>> '{mailOutcome,judgment,question}' = ${sqlEnumConstant(mailImportQuestion, "purchaser")})
          AND mail."ledgerPartyId"::text = split_part(changed.value, ':', 1)
          AND (
            op.result #>> '{mailOutcome,purchaserGroup,vendorId}' = split_part(changed.value, ':', 2)
            OR (op.result #> '{mailOutcome,purchaserGroup}' IS NULL AND EXISTS (
              SELECT 1 FROM "OrderMail" original
              WHERE original.id = mail."orderMailId"
                AND (original."vendorId" IS NULL
                  OR original."vendorId"::text = split_part(changed.value, ':', 2)))))`,
    },
    // A purchaser question reads the household's members and the Vendors a
    // sender names; members change rarely, so every pending question wakes.
    ...[`index:${purchaserMembers.name}:`, "row:user:"].map((family) =>
      everyScopeRule("emailState", family),
    ),
    {
      family: `index:${purchaserSender.name}:`,
      scopes: (senders) => sql`
        SELECT mail.id::text AS key FROM "Email" mail
        WHERE lower(mail.sender) LIKE ANY(${textArrayParam(senders.map((sender) => `%${sender.toLowerCase().replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`))})`,
    },
    // Identities a link choice or an automatic binding names.
    rowRule("row:Entity:", (ids) =>
      emailsNamingTokens(sql`SELECT unnest(${textArrayParam(ids)}) UNION
        SELECT shortcode FROM "Entity" WHERE id = ANY(${uuidArrayParam(ids)}) AND shortcode IS NOT NULL`),
    ),
    {
      family: `index:${entityShortcodes.name}:`,
      scopes: (codes) =>
        emailsNamingTokens(sql`SELECT unnest(${textArrayParam(codes)}) UNION
          SELECT id::text FROM "Entity" WHERE shortcode = ANY(${textArrayParam(codes)})`),
    },
  ],
  // RecordKey rows are read by their scope owner keys; operations and
  // standing purchasers by their indexes.
  unread: [
    "table:",
    "column:",
    "row:Decision:",
    "row:Vendor:",
    "row:RecordKey:",
    "row:RunOperation:",
  ],
};

export const emailState = defineReconciler<Input>({
  scope: "emailState",
  lane: "money",
  writeGate: "mail",
  version: 10,
  causes: {
    "emailState.import-research": 3,
    "emailState.investigate-unrelated-classification-email-accepted-p": 2,
    "emailState.recover-mail-import-ended-without-email-outcome": 4,
    "emailState.unresolved-mail-import": 3,
  },
  after: ["purchaseEvent", "shipment"],
  reads: [
    source.evidence(emailEvidence),
    source.evidence(emailLinkEventEvidence),
    source.evidence(orderEvidence),
    source.evidence(emailPredictionEvidence),
    source.bindings,
    source.table(
      decision,
      [
        "subject",
        "slot",
        "field",
        "channel",
        "kind",
        "value",
        "at",
        "actorKind",
      ],
      [eventLinkDecisions, emailLinkGroups],
    ),
    source.table(
      entityIdentity,
      ["kind", "deletedAt", "mergedIntoId", "shortcode"],
      [entityShortcodes],
    ),
    source.table(
      ledgerParty,
      ["kind", "userId", "deletedAt", "name", "shortcode"],
      [purchaserMembers],
    ),
    source.table(user, ["email", "emailVerified"]),
    source.table(
      vendor,
      ["orderEmailSenders", "orderEmailSenderPolicies", "website", "deletedAt"],
      [purchaserSender],
    ),
    // `runId` names the Run whose state decides an import outcome.
    source.table(email, [
      "checksum",
      "status",
      "sender",
      "shortcode",
      "createdAt",
      "ledgerPartyId",
      "orderMailId",
      "runId",
      "executionPolicy",
      "importAttempts",
      "trackingKeys",
      "deletedAt",
    ]),
    source.table(
      emailClassificationObservation,
      [
        "emailId",
        "classification",
        "stage",
        "reason",
        "classificationVersion",
        "application",
        "conflict",
        "checksum",
        "createdAt",
      ],
      [emailPredictions],
    ),
    source.table(
      sourceOrderObservation,
      ["emailId", "vendorId", "checksum", "extraction", "purchaseId"],
      [emailOrderObservations],
    ),
    source.table(
      orderMailEvent,
      ["orderMailId", "orderId", "amount", "supersededAt"],
      [originalEvents],
    ),
    source.table(purchase, purchaseColumns, [
      orderPurchaseCandidates,
      vendorPurchaseCandidates,
    ]),
    source.table(shipment, ["purchaseId", "trackingNumber", "deletedAt"]),
    source.table(shopOrder, ["linkedPurchaseId", "ledgerPartyId", "deletedAt"]),
    source.table(
      vendorAccount,
      [
        "ledgerPartyId",
        "deletedAt",
        "vendorId",
        "standingMailPurchaser",
        "updatedAt",
      ],
      [standingPurchasers],
    ),
    source.table(recordKey, recordKeyColumns, undefined, ["rejectedAt"]),
    source.table(orderMail, [
      "ledgerPartyId",
      "rawChecksum",
      "vendorId",
      "contentObjectKey",
      "hasRetainedText",
      "hasRetainedBody",
    ]),
    source.table(
      runOperation,
      ["kind", "result", "completedAt", "state"],
      [emailOutcomes],
      ["runId"],
    ),
    // A failed holder's code and detail say whether its end was transient.
    source.table(run, [
      "status",
      "purpose",
      "deletedAt",
      "retiredAt",
      "endedAt",
      "shortcode",
      "failureCode",
      "dispatchError",
    ]),
    source.table(emailReadSnapshot, [
      "relationshipFacts",
      "relationshipFactsComputedAt",
    ]),
  ],
  writes: [
    emailStateRecords,
    emailStateSnapshot,
    bindingWritesFor(emailLinkEventEvidence),
  ],
  dependents: emailStateDependents,
  /**
   * A recovered import returns its Email to Mail discovery in the fenced
   * publication, releasing only the hold of the Run the recovery named.
   */
  async publishGaps(tx, scope, gaps) {
    for (const gap of gaps) {
      if (
        gap.cohort !== IMPORT_READMIT_COHORT &&
        gap.cohort !== IMPORT_RETRY_COHORT
      )
        continue;
      const holder = gap.relatedSubjects
        ?.find((subject) => subject.startsWith(RECOVERY_RUN_PREFIX))
        ?.slice(RECOVERY_RUN_PREFIX.length);
      if (!holder) continue;
      await emitEmailRunAssignment(
        tx,
        await releaseRecoveredMailRunEmail(tx, {
          emailId: scope.key,
          runId: holder,
          resetAttempts: gap.cohort === IMPORT_READMIT_COHORT,
        }),
      );
    }
    if (gaps.length === 0) {
      await repositoryQueries(tx).execute(sql`
        UPDATE "Email" e
        SET status = ${emailStatus.enum.completed}, "updatedAt" = now()
        FROM "EmailReadSnapshot" snapshot
        WHERE e.id = ${scope.key}::uuid
          AND e.status = ${emailStatus.enum.unsettled}
          AND ${notDeleted("e")}
          AND snapshot."entityId" = e.id
          AND snapshot."relationshipFacts" #>> '{outcome,outcome}' = ${emailImportOutcome.enum.linked}
      `);
    }
    return gaps;
  },
  drift: {
    async keyedMatch(tx, computed, diff) {
      const changed = [...diff.bindingsAdd, ...diff.bindingsRemove];
      if (
        !changed.length ||
        changed.some((row) => row.fact.kind !== emailLinkEventEvidence.kind) ||
        diff.inserts.some((row) => !row.target.projection) ||
        diff.updates.some((row) => !row.target.projection) ||
        diff.removals.length ||
        diff.rejections.length ||
        diff.merges.length
      )
        return null;
      return {
        rule: "email-event-link",
        async verify() {
          const expected = computed.desired?.bindings
            .map(({ fact, eventKey }) => `${fact.id}:${eventKey}`)
            .sort();
          const actual = await repositoryQueries(tx).execute<{
            key: string;
          }>(sql`
            SELECT "factId" || ':' || "eventKey" AS key FROM "EvidenceBinding"
            WHERE "scopeKind"='emailState' AND "scopeKey"=${computed.scope.key}
              AND "factKind"=${emailLinkEventEvidence.kind} ORDER BY key`);
          if (
            !isEqual(
              expected,
              actual.rows.map((row) => row.key),
            )
          )
            throw new Error("The Email link changed during publication");
        },
      };
    },
  },
  async load(reads, keys) {
    // Every scope reads its own Email and the rows keyed by it through its
    // own scope, so a batchmate's input never dirties it. Each phase issues
    // its scoped reads in one tick: they coalesce into one statement per table.
    const rows = new Map(
      (
        await Promise.all(keys.map((key) => reads.for(key).rows(email, [key])))
      ).flatMap((found) => [...found]),
    );
    const own = await Promise.all(
      keys.map((key) => {
        const scoped = reads.for(key);
        const row = rows.get(key);
        const original = row?.orderMailId ? [row.orderMailId] : [];
        return Promise.all([
          scoped.lookup(emailClassificationObservation, emailPredictions, [
            key,
          ]),
          scoped.lookup(sourceOrderObservation, emailOrderObservations, [key]),
          scoped.lookup(orderMailEvent, originalEvents, original),
          scoped.rows(emailReadSnapshot, [key]),
          scoped.lookup(runOperation, emailOutcomes, [key]),
          scoped.rows(run, row?.runId ? [row.runId] : []),
          // The shared projections below join only this Email's original and
          // ledger party; these reads fence them for this scope alone.
          scoped.rows(orderMail, original),
          scoped.rows(ledgerParty, row ? [row.ledgerPartyId] : []),
        ]);
      }),
    );
    const outcomeRuns = await Promise.all(
      keys.map((key, index) =>
        reads.for(key).rows(
          run,
          [...own[index]![4].values()].map((operation) => operation.runId),
        ),
      ),
    );
    await Promise.all(
      keys.map((key, index) => {
        const row = rows.get(key);
        const [, , , , operations] = own[index]!;
        const groups = operations.flatMap((operation) => {
          const parsed = z
            .object({ mailOutcome: mailOutcomeSnapshot })
            .safeParse(operation.result);
          const outcome = parsed.data?.mailOutcome;
          const group = outcome?.purchaserGroup;
          return group &&
            outcome.checksum === row?.checksum &&
            group.partyId === row.ledgerPartyId
            ? [standingFactKey("mailPurchaser", group)]
            : [];
        });
        return reads
          .for(key)
          .lookup(vendorAccount, standingPurchasers, [...new Set(groups)]);
      }),
    );
    const events = own.flatMap(([, , found]) => found);
    const scopedBindings = await Promise.all(
      keys.map((key, index) =>
        reads.for(key).bindings({
          facts: own[index]![1].map((row) => ({
            kind: orderEvidence.kind,
            id: row.id,
          })),
        }),
      ),
    );
    const autoBindings = await Promise.all(
      keys.map((key, index) =>
        reads.for(key).bindings({
          facts: own[index]![2].map((event) => ({
            kind: emailLinkEventEvidence.kind,
            id: event.id,
          })),
        }),
      ),
    );
    const ownerKeys = scopedBindings.map(
      (bindings) =>
        new Set(
          bindings.map((binding) =>
            binding.basis === "baseline" &&
            binding.scope.kind === "purchaseEvent"
              ? binding.scope.key
              : binding.eventKey,
          ),
        ),
    );
    // The Purchases that own a scope's bound observations are read through
    // their owning purchaseEvent scopes: every RecordKey change of one raises
    // its scope owner key, and the owned Purchases are fenced by row below.
    const owners = await reads.selectEach(
      recordKey,
      new Map(
        keys.map((key, index) => [
          key,
          [...ownerKeys[index]!].map((owner) =>
            scopeOwnerKey({ kind: "purchaseEvent", key: owner }),
          ),
        ]),
      ),
      sql`${recordKey.scopeKind} = 'purchaseEvent'
      AND ${recordKey.entity} = ${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)} AND ${recordKey.scopeKey} = ANY(${textArrayParam(ownerKeys.flatMap((set) => [...set]))})`,
    );
    const subjects = [
      ...keys.map((key) => `email:${key}`),
      ...events.map((row) => `emailEvent:${row.id}`),
    ];
    // The link projection behind suggestions also reads every Email decision
    // that names one of this scope's order events. A new such decision raises
    // the event's index key; a later decision of a subject found here raises
    // that subject's decision key.
    const eventLinks = await Promise.all(
      keys.map((key, index) =>
        reads.for(key).lookup(
          decision,
          eventLinkDecisions,
          own[index]![2].map((row) => row.id),
        ),
      ),
    );
    const linkSubjects = keys.map(
      (key, index) =>
        new Set([
          recordSubject("email", key),
          ...eventLinks[index]!.flatMap((row) =>
            row.subject.startsWith("email:") ? [row.subject] : [],
          ),
        ]),
    );
    const choices = await reads.selectEach(
      decision,
      new Map(
        keys.map((key, index) => [
          key,
          [...linkSubjects[index]!].map(decisionKey),
        ]),
      ),
      sql`${decision.subject}=ANY(${textArrayParam(linkSubjects.flatMap((set) => [...set]))}) AND ${decision.channel} = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}`,
    );
    await Promise.all(
      keys.map(async (key, index) => {
        const scoped = reads.for(key);
        const tokens = choices
          .filter((choice) => linkSubjects[index]!.has(choice.subject))
          .flatMap((choice) => {
            const value = choice.value;
            return [
              ...(typeof value === "string" ? [value] : []),
              ...(value &&
              typeof value === "object" &&
              "purchaseId" in value &&
              typeof value.purchaseId === "string"
                ? [value.purchaseId]
                : []),
              ...(choice.field?.startsWith("link:")
                ? [choice.field.split(":")[1]!]
                : []),
            ];
          });
        const ids = new Set(canonicalUuids(tokens));
        await Promise.all([
          scoped.rows(entityIdentity, [...ids]),
          scoped.lookup(entityIdentity, entityShortcodes, [
            ...new Set(
              tokens.filter(
                (token) => purchaseShortcode.safeParse(token).success,
              ),
            ),
          ]),
        ]);
      }),
    );
    const linkChoices = choices.filter((row) => row.field?.startsWith("link:"));
    const linkTargets = await Promise.all(
      keys.map((key) => {
        const targets = linkChoices
          .filter((row) => row.subject === recordSubject("email", key))
          .map((row) => row.field!.split(":")[1]!);
        return reads
          .for(key)
          .rows(entityIdentity, targets)
          .then((found) => [
            ...targets,
            ...targets.flatMap((id) => {
              const merged = found.get(id)?.mergedIntoId;
              return merged ? [merged] : [];
            }),
          ]);
      }),
    );
    // Each scope fences the Purchases its shared projections can read before
    // they run: rows it names, and the order and Vendor memberships its own
    // order events search.
    const named = keys.map((_, index) => {
      const [, observations, events, , , , originals] = own[index]!;
      const vendorId = [...originals.values()][0]?.vendorId;
      return {
        ids: canonicalUuids([
          ...owners
            .filter((row) => ownerKeys[index]!.has(row.scopeKey))
            .map((row) => row.entityId),
          ...observations.flatMap((row) =>
            row.purchaseId ? [row.purchaseId] : [],
          ),
          ...linkTargets[index]!,
        ]),
        orders: events.flatMap((row) =>
          row.orderId !== null ? [row.orderId] : [],
        ),
        // The amount and date branch searches the original's Vendor.
        vendorId:
          vendorId &&
          events.some((row) => !row.supersededAt && row.amount !== null)
            ? vendorId
            : null,
      };
    });
    const fenced = await reads.selectEach(
      purchase,
      new Map(
        keys.map((key, index) => {
          const { ids, orders, vendorId } = named[index]!;
          return [
            key,
            [
              ...ids.map((id) => rowKey("Purchase", id)),
              ...orders.map((order) =>
                indexKey(orderPurchaseCandidates.name, order),
              ),
              ...(vendorId
                ? [indexKey(vendorPurchaseCandidates.name, vendorId)]
                : []),
            ],
          ];
        }),
      ),
      // Each source selects Purchase ids on its own plan; as OR branches of one
      // filter they scanned every Purchase.
      sql`${purchase.id} = ANY(ARRAY(
      SELECT unnest(${uuidArrayParam(named.flatMap((row) => row.ids))})
      UNION SELECT candidate.id FROM "Purchase" candidate
        WHERE candidate."orderId" = ANY(${textArrayParam(named.flatMap((row) => row.orders))})))`,
    );
    // Account ownership may hide a candidate. Fence those accounts even
    // when they cannot currently be shown to this Email.
    const candidates = await reads.prepare([], async (database) => {
      const result = await repositoryQueries(database).execute<{
        emailId: string;
        purchaseId: string;
        eventId: string;
        accountId: string | null;
        purchaserOverrideId: string | null;
      }>(sql`
        WITH link_decisions AS MATERIALIZED ${emailLinkDecisionsForEmailsSql(uuidArrayParam(keys))}
        SELECT "Email".id AS "emailId", matched."purchaseId", matched."eventId",
          candidate."vendorAccountId" AS "accountId",
          candidate."purchaserOverrideId" AS "purchaserOverrideId"
        FROM "Email" CROSS JOIN LATERAL (${emailSuggestedEvidenceSql("ignore", undefined, sql`link_decisions`)}) matched
        JOIN "Purchase" candidate ON candidate.id=matched."purchaseId"
        WHERE "Email".id=ANY(${uuidArrayParam(keys)})`);
      return result.rows;
    });
    const shipmentLinksByEmail = await reads.prepare([], (db) =>
      findPurchasesForEmailViaShipment(db, keys),
    );
    await Promise.all(
      keys.map((key) => {
        const linksForKey =
          shipmentLinksByEmail.get(parseEntityId("email", key)) ?? [];
        const scoped = reads.for(key);
        return Promise.all([
          scoped.rows(
            shipment,
            canonicalUuids(linksForKey.map((link) => link.shipmentId)),
          ),
          scoped.rows(
            shopOrder,
            canonicalUuids(
              linksForKey.flatMap((link) =>
                link.shopOrderId ? [link.shopOrderId] : [],
              ),
            ),
          ),
        ]);
      }),
    );
    const candidateAccounts = await Promise.all(
      keys.map((key, index) => {
        const { orders, ids } = named[index]!;
        const idSet = new Set(ids);
        const orderSet = new Set(orders);
        return reads
          .for(key)
          .rows(
            vendorAccount,
            canonicalUuids([
              ...candidates.flatMap((candidate) =>
                candidate.emailId === key && candidate.accountId
                  ? [candidate.accountId]
                  : [],
              ),
              ...fenced.flatMap((row) =>
                row.vendorAccountId &&
                (idSet.has(row.id) ||
                  (row.orderId && orderSet.has(row.orderId)))
                  ? [row.vendorAccountId]
                  : [],
              ),
            ]),
          );
      }),
    );
    const exact = await reads.prepare([], (db) =>
      readExactOrderLinkCandidates(db, { emailIds: keys }),
    );
    const accountsByEmail = new Map(
      keys.map((key, index) => [key, candidateAccounts[index]!]),
    );
    const suggestions = candidates.flatMap(
      ({ accountId, purchaserOverrideId, ...candidate }) => {
        const emailRow = rows.get(candidate.emailId);
        const account =
          accountId && accountsByEmail.get(candidate.emailId)?.get(accountId);
        const accountPartyId =
          account && !account.deletedAt ? account.ledgerPartyId : null;
        if (
          emailRow &&
          !purchaseOwnerMatchesParty({
            purchaserOverrideId,
            accountPartyId,
            partyId: emailRow.ledgerPartyId,
          })
        )
          return [];
        return [
          {
            ...candidate,
            automatic: exact.some(
              (match) =>
                match.emailId === candidate.emailId &&
                match.purchaseId === candidate.purchaseId &&
                match.eventId === candidate.eventId,
            ),
          },
        ];
      },
    );
    // Purchases a subject's assignment decisions name, by shortcode or id.
    const references = await reads.prepare([], (database) =>
      repositoryQueries(database).execute<{ subject: string; id: string }>(sql`
      SELECT DISTINCT choice.subject, coalesce(e."mergedIntoId",e.id) AS id FROM "Decision" choice
        CROSS JOIN LATERAL (VALUES
          (choice.value #>> '{}'),
          (choice.value->>'purchaseId'),
          (CASE WHEN starts_with(choice.field, 'link:') THEN split_part(choice.field, ':', 2) END)
        ) reference(token)
        JOIN "Entity" e ON (
          e.id = CASE WHEN pg_input_is_valid(reference.token, ${"uuid"}) THEN reference.token::uuid END
          AND e.id::text = reference.token
        ) OR e.shortcode = reference.token
        WHERE choice.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)} AND choice.subject = ANY(${textArrayParam(subjects)})`),
    );
    const referenced = keys.map((key, index) => {
      const owned = new Set([
        `email:${key}`,
        ...own[index]![2].map((row) => `emailEvent:${row.id}`),
      ]);
      return canonicalUuids([
        ...references.rows.flatMap((row) =>
          owned.has(row.subject) ? [row.id] : [],
        ),
        ...autoBindings[index]!.map(({ eventKey }) => eventKey.split(":")[0]!),
        ...suggestions.flatMap((row) =>
          row.emailId === key ? [row.purchaseId] : [],
        ),
        ...(shipmentLinksByEmail.get(parseEntityId("email", key)) ?? []).map(
          (link) => link.purchaseId,
        ),
      ]);
    });
    const boundTargets = await Promise.all(
      keys.map((key, index) =>
        reads
          .for(key)
          .rows(
            entityIdentity,
            canonicalUuids([
              ...autoBindings[index]!.map(
                ({ eventKey }) => eventKey.split(":")[0]!,
              ),
              ...(
                shipmentLinksByEmail.get(parseEntityId("email", key)) ?? []
              ).map((link) => link.purchaseId),
            ]),
          ),
      ),
    );
    for (const [index, refs] of referenced.entries())
      referenced[index] = canonicalUuids([
        ...refs,
        ...[...boundTargets[index]!.values()].flatMap((target) =>
          target.mergedIntoId ? [target.mergedIntoId] : [],
        ),
      ]);
    const referencedRows = await reads.selectEach(
      purchase,
      new Map(
        keys.map((key, index) => [
          key,
          referenced[index]!.map((id) => rowKey("Purchase", id)),
        ]),
      ),
      sql`${purchase.id} = ANY(${uuidArrayParam(referenced.flat())})`,
    );
    const purchases = [
      ...new Map(
        [...fenced, ...referencedRows].map((row) => [row.id, row] as const),
      ).values(),
    ];
    const byId = new Map<string, (typeof purchases)[number]>(
      purchases.map((row) => [row.id, row]),
    );
    // Each scope reads the accounts of the Purchases it names.
    const accounts = [
      ...new Map(
        (
          await Promise.all(
            keys.map((key, index) =>
              reads.for(key).rows(
                vendorAccount,
                [...named[index]!.ids, ...referenced[index]!].flatMap((id) => {
                  const account = byId.get(id)?.vendorAccountId;
                  return account ? [account] : [];
                }),
              ),
            ),
          )
        ).flatMap((found) => [...found]),
      ).values(),
    ];
    // Email rows, Purchase roster, subject decisions and redirect rows were
    // fenced before this shared projection. It adds no untracked authority.
    const scopedLinks = emailLinkDecisionsReadForEmails(uuidArrayParam(keys));
    const links = await reads.prepare([], (database) =>
      repositoryQueries(database)
        .select()
        .from(scopedLinks)
        .where(
          sql`${scopedLinks.emailId}=ANY(${textArrayParam(keys)}::uuid[])`,
        ),
    );
    const reasons = await reads.prepare([], (db) =>
      readEmailImportQuestionReasons(db, { ids: keys }),
    );
    const linkQuestionShortcodes = [
      ...new Set(
        reasons.flatMap(({ shortcode, reason }) =>
          reason === PURCHASE_LINK_QUESTION_REASON ? [shortcode] : [],
        ),
      ),
    ];
    const purchaseLinkActionsByShortcode =
      linkQuestionShortcodes.length > 0
        ? await reads.prepare([], (db) =>
            purchaseLinkQuestionActions(db, linkQuestionShortcodes),
          )
        : new Map();
    const importQuestions = new Map(
      await Promise.all(
        reasons.map(async ({ id, shortcode, reason }) => {
          const actions =
            reason === EMAIL_IMPORT_RESEARCH
              ? []
              : reason === PURCHASE_LINK_QUESTION_REASON
                ? (purchaseLinkActionsByShortcode.get(shortcode) ?? [])
                : await scopedPurchaserQuestionActions(
                    reads.for(id),
                    shortcode,
                    rows.get(id)?.sender ?? null,
                  );
          return [id, { reason, actions }] as const;
        }),
      ),
    );
    const eventGroups = own.map(([, , events, , , , originals], index) => {
      const row = rows.get(keys[index]!);
      const vendorId = row?.orderMailId
        ? originals.get(row.orderMailId)?.vendorId
        : null;
      return new Map(
        events.flatMap((event) => {
          const group =
            row && emailLinkGroup(row.ledgerPartyId, vendorId, event.orderId);
          return group ? [[event.id, group] as const] : [];
        }),
      );
    });
    const standingLinks = await Promise.all(
      keys.map((key, index) =>
        reads
          .for(key)
          .lookup(decision, emailLinkGroups, [
            ...new Set(eventGroups[index]!.values()),
          ]),
      ),
    );
    const at = new Date();
    return new Map(
      keys.map((key, index) => {
        const [predictions, observations, events, snapshot, operations, runs] =
          own[index]!;
        return [
          key,
          {
            key,
            row: rows.get(key),
            predictions,
            observations,
            events,
            purchases,
            accounts,
            owners,
            bindings: scopedBindings[index]!,
            links: links.filter((link) => link.emailId === key),
            groups: eventGroups[index]!,
            standingLinks: standingLinks[index]!,
            suggestions: suggestions.filter((row) => row.emailId === key),
            shipmentLinks:
              shipmentLinksByEmail.get(parseEntityId("email", key)) ?? [],
            snapshot: snapshot.get(key),
            importQuestion: importQuestions.get(key),
            at,
            operations,
            runs: [...new Map([...outcomeRuns[index]!, ...runs]).values()],
          },
        ];
      }),
    );
  },
  reconcile(input, c) {
    const row = input.row;
    if (!row || row.deletedAt) return c.done();
    const subject = recordSubject("email", row.id);
    const choices = c.assignments(subject);
    const predictions = input.predictions
      .filter((value) => value.checksum === row.checksum)
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          b.id.localeCompare(a.id),
      );
    const prediction = predictions.find(
      (value) => value.application === "applied",
    );
    const projected = {
      classification: prediction?.classification ?? row.classification,
      classificationStage: prediction?.stage ?? row.classificationStage,
      classificationReason: prediction?.reason ?? row.classificationReason,
      classificationVersion:
        prediction?.classificationVersion ?? row.classificationVersion,
    };
    const provenance: Record<string, string> = {};
    for (const field of emailStateColumns) {
      const held = choices.get(field);
      if (held) {
        Object.assign(projected, {
          [field]: held.kind === "none" ? null : held.value,
        });
        provenance[field] = held.id;
      }
    }
    const member = choices.get("classification");
    if (member?.kind === "set") {
      projected.classificationStage = "resolution";
      provenance.classificationStage = member.id;
    }
    c.patch(emailStateRecords, row.id, projected, { provenance });
    const { facts, linkOptions } = publishOrderLinks(input, row, c);
    const accountOwnerById = new Map<string, string>();
    for (const account of input.accounts) {
      if (!account.deletedAt)
        accountOwnerById.set(account.id, account.ledgerPartyId);
    }
    const gates = new Map(
      input.purchases.flatMap((value) =>
        !value.deletedAt && value.vendorId
          ? [
              [
                value.id,
                {
                  id: value.id,
                  vendorId: value.vendorId,
                  ownerId:
                    value.purchaserOverrideId ??
                    (value.vendorAccountId
                      ? (accountOwnerById.get(value.vendorAccountId) ?? null)
                      : null),
                },
              ] as const,
            ]
          : [],
      ),
    );
    const links = foldScopedEmailPurchaseFacts({
      facts,
      emailId: row.id,
      ownerId: row.ledgerPartyId,
      purchases: gates,
      scope: null,
    });
    const computedOutcome = outcomeFor(
      input,
      row,
      c,
      choices,
      projected.classification,
      facts.some((value) => value.kind === "accepted"),
      links.some((value) => value.state === "linked"),
      prediction,
    );
    const recovery = importRecoveryFor(input, row, computedOutcome, c);
    const outcome =
      recovery?.kind === "skip"
        ? {
            ...computedOutcome,
            reason: "Recovery of this mail import was skipped.",
          }
        : computedOutcome;
    const currentPurchaseEvidence = facts.some(
      (fact) =>
        !fact.changed && (fact.kind === "accepted" || fact.kind === "linked"),
    );
    const reported = predictions[0];
    // A classification Decision recorded after the conflicting prediction
    // already answered it, unless that Decision itself says unrelated.
    const answeredLater =
      member?.kind === "set" &&
      reported !== undefined &&
      member.at.getTime() > reported.createdAt.getTime() &&
      projected.classification !== "unrelated";
    if (
      currentPurchaseEvidence &&
      reported?.conflict?.kind === "accepted_unrelated" &&
      !answeredLater
    )
      c.gap.agent(
        "Investigate an unrelated classification on an Email with accepted Purchase evidence",
        {
          cause:
            "emailState.investigate-unrelated-classification-email-accepted-p",
          since: reported.createdAt,
        },
      );
    publishImportGap(
      input,
      row,
      outcome,
      projected.classification,
      currentPurchaseEvidence,
      recovery,
      c,
    );
    if (
      !linkOptions.size ||
      input.importQuestion?.reason !== PURCHASE_LINK_QUESTION_REASON
    )
      publishImportQuestion(input, row, outcome, c);
    const value = emailRelationshipResult.parse({
      facts,
      evidence: facts.map((fact) => ({
        purchaseId: fact.purchaseShortcode,
        kind: fact.kind,
        changed: fact.changed,
        proposedBy: fact.proposedBy,
      })),
      linked: links.some((value) => value.state === "linked"),
      linkState: strongestLinkState(links),
      purchaseLinks: links,
      outcome,
    });
    c.patch(emailStateSnapshot, row.id, {
      relationshipFacts: value,
      relationshipFactsComputedAt: isEqual(
        input.snapshot?.relationshipFacts,
        value,
      )
        ? input.snapshot!.relationshipFactsComputedAt
        : input.at,
      relationshipFactsDecision: {
        outcome: { kind: "value" },
        provenance: { kind: "computed" },
      },
      relationshipFactsSort: null,
    });
    return c.done();
  },
});
