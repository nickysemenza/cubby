import {
  actorInRun,
  systemActor,
  type ActorContext,
} from "@cubby/schemas/context";
import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import {
  type LedgerPartyId,
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
  type RunId,
  type VendorId,
  emailId,
  runEntityId,
} from "@cubby/schemas/identifiers";
import { decisionChannel } from "@cubby/schemas/kernel/stage";
import { authenticatedPurchaserEvidence } from "@cubby/schemas/mailbox-research";
import {
  commitPurchaseImportInput,
  commitPurchaseImportOut,
  extractedPurchaseLine,
  importExtractionOutcome,
  importWriterInput,
  importSourceKind,
  preparePurchaseImportInput,
  preparePurchaseImportOut,
  runFindingEntity,
  importOperationStatusInput,
  importOperationStatusOut,
  type CommitPurchaseImportInput,
  type ExtractedOrderCandidate,
  type ExtractedPurchaseLine,
  type PreparePurchaseImportInput,
  type PurchaseImportRunExecution,
} from "@cubby/schemas/purchase-import";
import { minorToMoney, moneyToMinor } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, count, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import type { DecisionPort } from "~/server/ai/decision-model";
import { mailAttributionChoices } from "~/server/ai/policy/prompts/mail";
import type { Database } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  getDb,
  withTransaction,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { recordKey, evidenceBinding } from "~/server/db/kernel-schema";
import {
  checkPiWriteScope,
  inDelegatedPreparedImport,
} from "~/server/db/pi-write-context";
import {
  auditLog,
  expense,
  importPreparedLine,
  importPreparedOrder,
  email as emailTable,
  product,
  purchase,
  run as runTable,
  runFinding,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { emailLinkDecisionsReadForEmails } from "~/server/domains/email/repo/email-decision-sql";
import { readEmailPurchaseAssociations } from "~/server/domains/email/repo/email-purchase-associations";
import { reconcileEmailOrderInputs } from "~/server/domains/email/repo/email-purchase-decision";
import { assertMemberDistinctForImport } from "~/server/domains/email/repo/purchase-link-choice";
import { decideExpenseLineRole } from "~/server/domains/expense/service/expense-line-role";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { amazonAsin } from "~/server/domains/product/repo/amazon-asin";
import {
  externalIdKey,
  findProductsByExternalIds,
  type ProductHit,
  type ExternalIdPair,
} from "~/server/domains/product/repo/find-by-external-ids";
import { productIdentityOverlap } from "~/server/domains/product/repo/match/product-identity-overlap";
import { resolveVendorProductIdentifierSource } from "~/server/domains/product/repo/product-identifier-source";
import {
  findProductIdentityReviewCandidatesByName,
  findProductNameCandidatesByName,
  PRODUCT_IDENTITY_REVIEW_REASON,
} from "~/server/domains/product/repo/resolve-names";
import { auditAllImportBatches } from "~/server/domains/purchase-import/operations/run-review";
import {
  acceptedOrders,
  acceptedOrdersForEmailSql,
} from "~/server/domains/purchase-import/repo/accepted-order-read";
import {
  type ImportScope,
  ImportSourceUnavailable,
  loadImportScope,
  canonicalMailSourceKey,
  parseMailSourceKey,
  type RetainedMailSource,
  retainedMailSource,
  readUnchangedMailSource,
} from "~/server/domains/purchase-import/repo/import-scope";
import {
  fenceStandaloneMailSources,
  type StandaloneMailSourceFence,
} from "~/server/domains/purchase-import/repo/mail-import-run";
import { emitEmailRunAssignment } from "~/server/domains/purchase-import/repo/mail-run-kernel";
import {
  MAIL_SOURCE_TRANSFER_OPERATION,
  mailSourceTransferReceipt,
} from "~/server/domains/purchase-import/repo/mail-run-membership";
import { settleMailRunInReview } from "~/server/domains/purchase-import/repo/mail-run-settlement";
import {
  MODEL_STYLE_MATCH_REASON,
  modelStyleTokens,
  sharesModelWithinManufacturer,
} from "~/server/domains/purchase-import/repo/manufacturer-identity";
import { PAYMENT_REVIEW_QUESTIONS } from "~/server/domains/purchase-import/repo/payment-match";
import {
  resolveImportSourceOrder,
  recordRetainedImportAcceptance,
} from "~/server/domains/purchase-import/repo/source-claim-family";
import { sourceOrderKey } from "~/server/domains/purchase-import/repo/source-order-key";
import { actorSnapshot, ensureRun } from "~/server/domains/run/repo/ensure-run";
import { executeAtomicOperation } from "~/server/domains/run/repo/operation";
import { publishPreparedImport } from "~/server/domains/run/repo/prepared-import-work";
import {
  assertRunCapability,
  runPurposePolicy,
} from "~/server/domains/run/repo/purpose-policy";
import { publishRunFinding } from "~/server/domains/run/repo/run-finding";
import {
  insertOperation,
  readOperation,
  setOperationResult,
} from "~/server/domains/run/repo/run-operation";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  householdWrite,
  decide,
  isDriftGap,
  recordSubject,
} from "~/server/kernel/api";
import { enterWriteTransaction } from "~/server/kernel/gate";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import {
  type ExistingOrderCandidate,
  RECEIPT_DAYS,
  readExistingOrderCandidates,
  readWaitWokenPurchases,
  sortedAmounts,
} from "../repo/existing-order-candidates";
import {
  assertCreatedVendorIdentity,
  importVendorCandidates,
  resolveImportVendor,
} from "../repo/import-vendor";
import { readMailOwnerEvidence } from "../repo/mail-owner";
import type { MailOwnerContext } from "../repo/mail-owner-types";
import {
  appendOrderEvidence,
  orderEventKey,
  orderPaymentKeys,
} from "../repo/order-evidence";
import {
  canonicalOrderId,
  findVendorOrderOwner,
  normalizeOrderKey,
  reviewedVendorOrderOwner,
} from "../repo/order-identity";
import {
  assertPurchaserBinding,
  assertTargetOwnedBy,
  readPurchaserProof,
  runVendorAccountFor,
} from "../repo/purchaser-evidence";
import { settleOrderEvidence } from "../repo/settle-order-evidence";
import {
  lineExternalIdentity,
  lineIdentifierRequests,
} from "../repo/writer-decisions";
import { planFallbackExpenses } from "../repo/writer-plan";
import { mailJudgmentEvidence } from "../service/mail-source-judgment";
import { attachOrderLineThumbnails } from "./line-thumbnails";
import {
  prepareMailAttachmentDecisions,
  type PreparedMailAttachmentDecisions,
} from "./mail-attachment-purpose";
import {
  applyMailSourceAdmissions,
  prepareMailSourceAdmissions,
} from "./mail-source-admission";
import { linkImportedMail } from "./mail-tool";

const operationArgs = (input: {
  prepareOperationId: string;
  defaultTrade?: CommitPurchaseImportInput["defaultTrade"];
  defaultProjectId?: CommitPurchaseImportInput["defaultProjectId"];
  resolutions: CommitPurchaseImportInput["resolutions"];
}) => ({
  prepareOperationId: input.prepareOperationId,
  defaultTrade: input.defaultTrade,
  defaultProjectId: input.defaultProjectId,
  resolutions: input.resolutions,
});

/**
 * The Run an import call writes under: Pi names its own Run by private id and
 * a member names the Run its preparation returned.
 */
async function importRunScope(
  db: Database,
  actor: ActorContext,
  execution: PurchaseImportRunExecution,
): Promise<ImportScope> {
  if (execution.runId)
    return loadImportScope(db, runEntityId.parse(execution.runId), actor);
  if (execution.run)
    return loadImportScope(
      db,
      await resolveOrThrow(db, "run", execution.run),
      actor,
    );
  throw new Error(
    "Name the import Run (`run`) that this import's preparation returned.",
  );
}

/**
 * An order's Vendor: named by id, matched or created from its named seller
 * (`resolveImportVendor`), else the import Run's own. A named seller also
 * returns the candidates it was matched against, read before any creation.
 */
async function preparedOrderVendor(
  db: Database,
  order: PreparePurchaseImportInput["orders"][number],
  scope: ImportScope,
  mail: RetainedMailSource | null | undefined,
  actor: ActorContext,
) {
  const seller = order.vendor
    ? {
        name: order.vendor.name,
        sender: mail?.sender ?? null,
        evidence: mail ? order.source.externalKey : null,
        distinctFrom: order.vendor.distinctFrom,
        website: order.vendor.website ?? null,
        sources: order.vendor.sources,
      }
    : null;
  const vendorCandidateRows = seller
    ? await importVendorCandidates(db, seller)
    : [];
  const vendorCandidates = vendorCandidateRows.map(
    ({ candidate }) => candidate,
  );
  const vendorId = order.vendorId
    ? await resolveOrThrow(db, "vendor", order.vendorId)
    : seller
      ? await resolveImportVendor(db, seller, actor, vendorCandidateRows)
      : scope.vendorId;
  if (!vendorId)
    throw new Error("Name each order's Vendor (vendorId or vendor.name).");
  // Resolution and this fence share the preparation transaction: a refused
  // Vendor rolls back, while Sender proof can still learn a valid alias.
  if (
    scope.purpose === "mail_import" &&
    scope.vendorId &&
    vendorId !== scope.vendorId
  )
    throw new Error("This Mail import is limited to its selected Vendor.");
  const [created] = await getDb(db)
    .select({
      now: sql<boolean>`${vendor.createdAt} >= transaction_timestamp()`,
    })
    .from(vendor)
    .where(eq(vendor.id, vendorId));
  return { vendorId, vendorCandidates, createdVendor: created?.now === true };
}

/**
 * The one live Purchase of this Vendor a retained Email is already linked
 * to. An order with no order id cannot converge on an existing Purchase by
 * (Vendor, order id), so importing it without a target would book its lines
 * a second time; the reviewed link is the target instead. An Email linked to
 * several Purchases stays ambiguous and keeps no default.
 */
async function soleLinkedPurchase(
  db: Database,
  mail: RetainedMailSource | null,
  vendorId: VendorId,
) {
  if (!mail) return null;
  const [message] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, mail.ledgerPartyId),
        eq(emailTable.provider, "gmail"),
        eq(emailTable.mailboxId, mail.mailboxId),
        eq(emailTable.messageId, mail.messageId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  if (!message) return null;
  const linked = (
    await readEmailPurchaseAssociations(db, parseEntityId("email", message.id))
  ).filter((row) => !row.purchaseDeleted);
  const [only] = linked;
  if (!only || linked.length !== 1) return null;
  const [target] = await getDb(db)
    .select({ vendorId: purchase.vendorId })
    .from(purchase)
    .where(eq(purchase.id, only.id))
    .limit(1);
  return target?.vendorId === vendorId
    ? { id: only.id, shortcode: only.shortcode }
    : null;
}

/**
 * A mail order with no target must not silently become a second Purchase of
 * an order Cubby already holds. When no Purchase carries its order id, every
 * existing-order candidate (a Purchase from the same thread whose order id
 * does not differ, a statement lump of the printed total, or a Purchase with
 * the order's receipt identity on any member's account) must be the target
 * or named in `distinctFromPurchases`. Candidacy alone never chooses the
 * target. Prepare runs it and commit runs it again under the gate, where a
 * candidate that appeared since preparation refuses.
 */
/** An id-less order committed earlier in the same batch. */
type BatchReceipt = {
  stableOrderId: string;
  vendorId: VendorId;
  date: string;
  totalMinor: bigint;
  lineAmountsMinor: readonly bigint[];
};

async function assertExistingOrdersReviewed(
  db: Database,
  input: {
    mail: RetainedMailSource | null;
    vendorId: VendorId;
    candidate: ExtractedOrderCandidate;
    distinctFrom: readonly string[];
    phase: "prepare" | "commit";
    /** Commit: id-less orders this batch already wrote, compared under the gate. */
    batch?: BatchReceipt[];
    stableOrderId?: string;
  },
) {
  const { mail, candidate: order } = input;
  if (!mail) return;
  const orderId = canonicalOrderId(order.orderId);
  if (
    orderId &&
    (await findVendorOrderOwner(db, { vendorId: input.vendorId, orderId }))
      .kind !== "none"
  )
    return;
  const total = order.currency === "USD" ? order.printedGrandTotal : null;
  const receiptDate = order.orderedAt
    ? householdLocalDate(new Date(order.orderedAt))
    : mail.receivedAt
      ? householdLocalDate(mail.receivedAt)
      : null;
  const lineAmountsMinor = order.lines.flatMap((line) =>
    line.amount === null ? [] : [moneyToMinor(line.amount)],
  );
  // Two Emails of one id-less order in one commit both see no Purchase yet:
  // compare them with each other. Differing itemized lines clear a match.
  if (input.batch && !orderId && total !== null && receiptDate) {
    const totalMinor = moneyToMinor(total);
    const twin = input.batch.find(
      (row) =>
        row.vendorId === input.vendorId &&
        row.totalMinor === totalMinor &&
        Math.abs(plainDateDaysBetween(row.date, receiptDate)) <= RECEIPT_DAYS &&
        !(
          row.lineAmountsMinor.length >= 2 &&
          lineAmountsMinor.length >= 2 &&
          sortedAmounts(row.lineAmountsMinor) !==
            sortedAmounts(lineAmountsMinor)
        ),
    );
    if (twin)
      throw createAppError(
        "ORDER_IDENTITY_CANDIDATE",
        `Prepared orders ${twin.stableOrderId} and ${input.stableOrderId ?? "this order"} may be one order: same Vendor, date window and total. Commit one, then prepare the other again with targetPurchaseId set to its Purchase or naming it in distinctFromPurchases.`,
      );
    input.batch.push({
      stableOrderId: input.stableOrderId ?? "",
      vendorId: input.vendorId,
      date: receiptDate,
      totalMinor,
      lineAmountsMinor,
    });
  }
  // Every candidate, not the claim's display: a hidden match must still block.
  const candidates = await readExistingOrderCandidates(
    db,
    {
      ledgerPartyId: mail.ledgerPartyId,
      vendorId: input.vendorId,
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
      threadId: mail.threadId,
      receivedAt: mail.receivedAt,
    },
    {
      lumpAmount: total,
      receipt:
        total !== null && receiptDate
          ? {
              date: receiptDate,
              totalMinor: moneyToMinor(total),
              orderId,
              lineAmountsMinor,
            }
          : null,
    },
  );
  const distinct = new Set(input.distinctFrom);
  const unreviewed = candidates.filter(
    (candidate) =>
      !distinct.has(candidate.id) &&
      !candidate.differentLines &&
      (candidate.basis === "thread"
        ? candidate.orderId === null ||
          orderId === null ||
          normalizeOrderKey(candidate.orderId) === normalizeOrderKey(orderId)
        : total !== null),
  );
  // A readmitted wait's import must account for what woke it, at any date.
  const woken =
    input.phase === "commit"
      ? (
          await readWaitWokenPurchases(db, {
            emailId: mail.emailId,
            checksum: mail.rawChecksum,
          })
        ).filter(
          (id) => !distinct.has(id) && !unreviewed.some((row) => row.id === id),
        )
      : [];
  if (woken.length)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${woken.join(", ")} (the evidence that reopened this Email's wait) may already hold this order. Prepare again with targetPurchaseId set to it, or name it in distinctFromPurchases.`,
    );
  const describe = (candidate: ExistingOrderCandidate) =>
    `${candidate.id} (${
      candidate.basis === "thread"
        ? "same Email thread"
        : candidate.basis === "statement_lump"
          ? "statement booking"
          : `same Vendor, date window and total${candidate.sameLines ? " and line amounts" : ""}${candidate.otherMember ? ", on the other member's account" : ""}`
    })`;
  if (unreviewed.length)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${unreviewed.map(describe).join(", ")} may already hold this order${
        input.phase === "commit"
          ? ", created since this import was prepared"
          : ""
      }. Compare identifiers, lines, totals and dates, then ${
        input.phase === "commit" ? "prepare again with " : "set "
      }targetPurchaseId to the same order or name each in distinctFromPurchases. A Purchase with the same line amounts and an accepted source is this order: link the Email to it instead of importing.`,
    );
}

/** Each order's verified retained Email, checked before any write. */
async function retainedMailSources(
  db: Database,
  scope: ImportScope,
  orders: PreparePurchaseImportInput["orders"],
) {
  const retained = new Map<
    PreparePurchaseImportInput["orders"][number],
    RetainedMailSource | null
  >();
  for (const order of orders)
    retained.set(
      order,
      await retainedMailSource(db, scope, order.source, order.evidenceChecksum),
    );
  return retained;
}

async function prepareProductCandidates(
  db: Database,
  vendorId: VendorId,
  lines: readonly ExtractedPurchaseLine[],
) {
  const principal = lines.filter((line) => line.lineKind === "principal");
  const identified = principal.filter(
    (line) => line.sku || amazonAsin(line.productUrl),
  );
  const source = identified.length
    ? await resolveVendorProductIdentifierSource(db, {
        vendorId,
        urls: identified.map(({ productUrl }) => productUrl),
      })
    : "";

  const requests = new Map(
    principal.map((line) => [line, lineIdentifierRequests(source, line)]),
  );
  const titles = [...new Set(principal.map((line) => line.title))];
  const modelTokensByTitle = new Map(
    titles.map((title) => [
      title,
      modelStyleTokens(title).map((token) => token.toLowerCase()),
    ]),
  );
  const modelGroups = [...modelTokensByTitle].flatMap(([title, tokens]) =>
    tokens.length ? [{ title, tokens }] : [],
  );
  const exactHits = await findProductsByExternalIds(
    db,
    [...requests.values()].flat(),
  );
  const names = await findProductNameCandidatesByName(db, titles);
  const reviews = await findProductIdentityReviewCandidatesByName(db, titles);
  const database = getDb(db);
  const modelTitle = sql<string>`model_group.title`;
  const modelMatches = database
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandName: productBrandNameSql(product.brandId).as("brandName"),
      model: product.model,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        sql`lower(${product.model}) = ANY(model_group.tokens)`,
      ),
    )
    .limit(20)
    .as("model_match");
  const modelsByTitle = new Map<string, Omit<NameCandidate, "brandCode">[]>();
  if (modelGroups.length) {
    const rows = await database
      .select({
        title: modelTitle,
        id: modelMatches.id,
        shortcode: modelMatches.shortcode,
        name: modelMatches.name,
        brandName: modelMatches.brandName,
        model: modelMatches.model,
      })
      .from(sql`jsonb_to_recordset(${JSON.stringify(modelGroups)}::jsonb)
        AS model_group(title text, tokens text[])`)
      .innerJoinLateral(modelMatches, sql`true`);
    for (const { title, ...row } of rows) {
      const matches = modelsByTitle.get(title);
      if (matches) matches.push(row);
      else modelsByTitle.set(title, [row]);
    }
  }
  return new Map(
    principal.map((line) => {
      const name = names.get(line.title);
      return [
        line,
        rankProductCandidates({
          line,
          requests: requests.get(line) ?? [],
          exactHits,
          fuzzy: name?.candidates ?? [],
          exactNameIds: new Set(name?.exact.map(({ id }) => id)),
          review: reviews.get(line.title) ?? [],
          sharedModel: modelsByTitle.get(line.title) ?? [],
        }),
      ];
    }),
  );
}

type NameCandidate = NonNullable<
  ReturnType<Awaited<ReturnType<typeof findProductNameCandidatesByName>>["get"]>
>["candidates"][number];

function rankProductCandidates({
  line,
  requests,
  exactHits,
  fuzzy,
  exactNameIds,
  review,
  sharedModel,
}: {
  line: ExtractedPurchaseLine;
  requests: readonly ExternalIdPair[];
  exactHits: ReadonlyMap<string, ProductHit[]>;
  fuzzy: readonly NameCandidate[];
  exactNameIds: ReadonlySet<ProductId>;
  review: readonly NameCandidate[];
  sharedModel: readonly Omit<NameCandidate, "brandCode">[];
}) {
  const exact = [
    ...new Map(
      requests
        .flatMap((request) => exactHits.get(externalIdKey(request)) ?? [])
        .map((hit) => [hit.id, hit]),
    ).values(),
  ];
  const reviewIds = new Set(review.map(({ id }) => id));
  const exactProductIds = new Set(exact.map(({ id }) => id));
  // A shared model/style number only ranks: it never claims an exact variant.
  const modelRanked = sharedModel.filter(
    (hit) =>
      !exactProductIds.has(hit.id) &&
      sharesModelWithinManufacturer(line.title, hit),
  );
  const modelRankedIds = new Set(modelRanked.map(({ id }) => id));
  // Exact names rank right after exact identifiers: commit refuses a new
  // Product beside either without a Distinct-from decision.
  // Name lookup admits a single shared token; past exact names, a fuzzy hit
  // must also share the item's identity, its own brand counting only when the
  // line names it.
  const fuzzyRest = fuzzy.filter(
    (hit) =>
      !exactProductIds.has(hit.id) &&
      !modelRankedIds.has(hit.id) &&
      (exactNameIds.has(hit.id) ||
        productIdentityOverlap(
          {
            name: line.title,
            brandName:
              hit.brandName &&
              line.title.toLowerCase().includes(hit.brandName.toLowerCase())
                ? hit.brandName
                : null,
          },
          hit,
        ).relevant),
  );
  return [
    ...exact,
    ...fuzzyRest.filter(({ id }) => exactNameIds.has(id)),
    ...modelRanked,
    ...review.filter(
      ({ id }) =>
        !exactProductIds.has(id) &&
        !exactNameIds.has(id) &&
        !modelRankedIds.has(id),
    ),
    ...fuzzyRest.filter(
      ({ id }) => !exactNameIds.has(id) && !reviewIds.has(id),
    ),
  ]
    .slice(0, 20)
    .map(({ id, shortcode, ...candidate }) => ({
      productId: shortcode,
      ...candidate,
      exactIdentifierMatch: exactProductIds.has(id),
      exactNameMatch: exactNameIds.has(id),
      matchReason: modelRankedIds.has(id)
        ? MODEL_STYLE_MATCH_REASON
        : reviewIds.has(id)
          ? PRODUCT_IDENTITY_REVIEW_REASON
          : undefined,
    }));
}

type PreparedLineChoice = CommitPurchaseImportInput["resolutions"][number];

function stableMerchandiseIdentity(line: ExtractedPurchaseLine) {
  if (
    line.lineKind !== "principal" ||
    (line.costType !== "materials" && line.costType !== "tools") ||
    (line.amount !== null && line.amount < 0)
  )
    return null;
  return lineExternalIdentity(line, "");
}

function automaticProductChoice(
  line: ExtractedPurchaseLine,
  candidates: ReturnType<typeof rankProductCandidates>,
  lines: readonly ExtractedPurchaseLine[],
): PreparedLineChoice["resolution"] | null {
  const identity = stableMerchandiseIdentity(line);
  if (!identity) return null;
  const title = line.title.toLowerCase();
  // Repeated lines can share a binding only when both their item key and
  // their description agree. Same title with different keys needs review.
  if (
    lines.some((other) => {
      if (other === line || other.lineKind !== "principal") return false;
      const otherIdentity = lineExternalIdentity(other, "");
      const sameTitle = title === other.title.toLowerCase();
      if (!sameTitle) return otherIdentity === identity;
      if (otherIdentity !== identity) return true;
      const asin = amazonAsin(line.productUrl);
      const otherAsin = amazonAsin(other.productUrl);
      return Boolean(asin && otherAsin && asin !== otherAsin);
    })
  )
    return null;
  if (!candidates.length) return { kind: "new" };
  if (candidates.length !== 1) return null;
  const [candidate] = candidates;
  if (!candidate?.exactIdentifierMatch || !candidate.exactNameMatch)
    return null;
  return {
    kind: "existing",
    productId: parseShortcodeFor("product", candidate.productId),
  };
}

async function priorOrderCaptures(
  db: Database,
  ledgerPartyId: LedgerPartyId,
  orderKeys: string[],
) {
  return getDb(db)
    .select({
      orderKey: sourceOrderObservation.orderKey,
      vendorId: sourceOrderObservation.vendorId,
      sourceKind: sourceOrderObservation.sourceKind,
      sourceExternalKey: sourceOrderObservation.sourceExternalKey,
      checksum: sourceOrderObservation.checksum,
      extraction: sourceOrderObservation.extraction,
      productBindings: sourceOrderObservation.productBindings,
      primaryDocumentImageId: sourceOrderObservation.primaryDocumentImageId,
      screenshotImageId: sourceOrderObservation.screenshotImageId,
    })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.ledgerPartyId, ledgerPartyId),
        inArray(sourceOrderObservation.orderKey, orderKeys),
      ),
    )
    .orderBy(sourceOrderObservation.createdAt, sourceOrderObservation.id);
}

function matchesOrderCapture(
  row: Awaited<ReturnType<typeof priorOrderCaptures>>[number],
  candidate: Pick<
    typeof sourceOrderObservation.$inferSelect,
    | "orderKey"
    | "vendorId"
    | "sourceKind"
    | "sourceExternalKey"
    | "checksum"
    | "extraction"
    | "primaryDocumentImageId"
    | "screenshotImageId"
  >,
) {
  return (
    row.orderKey === candidate.orderKey &&
    row.vendorId === candidate.vendorId &&
    row.sourceKind === candidate.sourceKind &&
    row.sourceExternalKey === candidate.sourceExternalKey &&
    row.checksum === candidate.checksum &&
    row.primaryDocumentImageId === candidate.primaryDocumentImageId &&
    row.screenshotImageId === candidate.screenshotImageId &&
    canonicalJson(jsonSnapshot.parse(row.extraction)) ===
      canonicalJson(jsonSnapshot.parse(candidate.extraction))
  );
}

type TargetRow = typeof purchase.$inferSelect;

/** The writer's own target fences, checked at prepare and again at commit. */
function assertReviewedTarget(
  input: {
    vendorId: VendorId;
    orderId: string | null;
    targetPurchaseId?: string | null;
  },
  found: {
    chosen: TargetRow | undefined;
    ordered: TargetRow | undefined;
    claim: { purchaseId: string } | undefined;
  },
) {
  const { chosen, ordered, claim } = found;
  if (input.targetPurchaseId && !chosen)
    throw new Error("The reviewed Purchase target no longer exists.");
  // A fresh no-ID original may converge on the reviewed Purchase that already
  // knows its order id; accepting the source preserves that known identity.
  if (
    chosen &&
    (chosen.vendorId !== input.vendorId ||
      (chosen.orderId !== null &&
        input.orderId !== null &&
        normalizeOrderKey(chosen.orderId) !== normalizeOrderKey(input.orderId)))
  )
    throw new Error(
      "The reviewed Purchase target has a different vendor or order identity.",
    );
  if (chosen && ordered && chosen.id !== ordered.id)
    throw new Error(
      "Another Purchase already owns this vendor order. Review the two Purchases before importing.",
    );
  if (chosen && claim && claim.purchaseId !== chosen.id)
    throw new Error("This source already belongs to a different Purchase.");
}

async function computeTargetFingerprint(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    sourceKind: z.infer<typeof importSourceKind>;
    sourceExternalKey: string;
    orderId: string | null;
    targetPurchaseId?: string | null;
  },
) {
  const database = getDb(db);
  const retained = await resolveImportSourceOrder(
    database,
    {
      ledgerPartyId: input.ledgerPartyId,
      kind: input.sourceKind,
      externalKey: input.sourceExternalKey,
      orderKey: sourceOrderKey(input),
      vendorId: input.vendorId,
    },
    { lock: "share", writable: true },
  );
  const claim = retained?.association;
  const ordered = await reviewedVendorOrderOwner(
    db,
    { vendorId: input.vendorId, orderId: input.orderId },
    input.targetPurchaseId,
  );
  const [chosen] = input.targetPurchaseId
    ? await database
        .select()
        .from(purchase)
        .where(
          and(
            eq(purchase.id, parseEntityId("purchase", input.targetPurchaseId)),
            notDeleted(purchase),
          ),
        )
        .limit(1)
    : [];
  assertReviewedTarget(input, { chosen, ordered, claim });
  const target = chosen ?? ordered;
  const expenses = target
    ? await database
        .select({ id: expense.id, updatedAt: expense.updatedAt })
        .from(expense)
        .where(and(eq(expense.purchaseId, target.id), notDeleted(expense)))
        .orderBy(asc(expense.id))
    : [];
  return sha256Hex(
    JSON.stringify({
      claim: claim
        ? {
            id: claim.id,
            checksum: claim.checksum,
            purchaseId: claim.purchaseId,
            updatedAt: claim.updatedAt.toISOString(),
          }
        : null,
      target: target
        ? {
            ...target,
            statedTotal:
              target.statedTotal === null
                ? null
                : minorToMoney(target.statedTotal),
            updatedAt: target.updatedAt.toISOString(),
          }
        : null,
      expenses: expenses.map((row) => ({
        id: row.id,
        updatedAt: row.updatedAt.toISOString(),
      })),
    }),
  );
}

const computeEvidenceFingerprint = (input: {
  source: unknown;
  evidenceChecksum: string;
  extractionRevision: string;
  extraction: unknown;
  primaryDocumentImageId: string | null;
  screenshotImageId: string | null;
}) => sha256Hex(JSON.stringify(input));

type StoredPreparation = {
  order: typeof importPreparedOrder.$inferSelect;
  lines: Array<typeof importPreparedLine.$inferSelect>;
};

async function loadPreparation(
  db: Database,
  runId: RunId,
  prepareOperationId: string,
): Promise<StoredPreparation[]> {
  const database = getDb(db);
  const orders = await database
    .select()
    .from(importPreparedOrder)
    .where(
      and(
        eq(importPreparedOrder.runId, runId),
        eq(importPreparedOrder.prepareOperationId, prepareOperationId),
      ),
    )
    .orderBy(asc(importPreparedOrder.createdAt), asc(importPreparedOrder.id));
  if (orders.length === 0) throw new Error("Prepared import was not found");
  const lines = await database
    .select()
    .from(importPreparedLine)
    .where(
      inArray(
        importPreparedLine.preparedOrderId,
        orders.map(({ id }) => id),
      ),
    )
    .orderBy(
      asc(importPreparedLine.preparedOrderId),
      asc(importPreparedLine.position),
    );
  return orders.map((order) => ({
    order,
    lines: lines.filter((line) => line.preparedOrderId === order.id),
  }));
}

// Two orders of one source with the same Vendor and order id (or both
// without one) would collapse into one source order on commit.
function claimDistinctSourceOrder(
  seen: Set<string>,
  order: PreparePurchaseImportInput["orders"][number],
  vendorId: VendorId,
) {
  const key = JSON.stringify([
    order.source.kind,
    order.source.externalKey,
    sourceOrderKey({
      vendorId,
      orderId: order.extraction.candidate?.orderId ?? null,
    }),
  ]);
  if (seen.has(key))
    throw new Error(
      "Two orders from one source name the same Vendor and order id; prepare distinct orders or one order.",
    );
  seen.add(key);
}

/** Called under the Run lock, after completed-operation replay and before any business writes. */
async function assertLiveImportScope(
  db: Database,
  actor: ActorContext,
  expected: ImportScope,
) {
  const live = await loadImportScope(db, expected.runId, actor);
  if (live.status !== "running")
    throw new Error(`Purchase import run is fenced in ${live.status}`);
  if (
    live.ledgerPartyId !== expected.ledgerPartyId ||
    live.vendorAccountId !== expected.vendorAccountId ||
    live.vendorId !== expected.vendorId ||
    live.purpose !== expected.purpose
  )
    throw new Error("Purchase import run scope changed during preparation");
}

/**
 * What a member's own import saw holding each retained Email it prepared: one
 * entry per parent Email, kept only in the prepare operation's stored result
 * for commit to compare against. Prepare, its replay and the operation status
 * return the public result without it.
 */
const sourceOwnerObservation = z.object({
  parentOrderMailId: z.uuid(),
  checksum: z.string(),
  holder: z
    .object({
      runId: runEntityId,
      ownerStatus: z.string(),
      sourceStatus: z.string(),
    })
    .nullable(),
});
const SOURCE_OWNER_OBSERVATIONS = "sourceOwnerObservations";
/**
 * What prepare saw for each order, for commit's checks, kept like the owner
 * observations: the checksum-bound attribution label judged for its Email and
 * a member session's signed-in order page (the purchaser check), and whether
 * this preparation created its Vendor (the Vendor identity recheck).
 */
const orderObservation = z.object({
  stableOrderId: z.string(),
  judgment: z.enum(mailAttributionChoices).nullable(),
  authenticated: authenticatedPurchaserEvidence.nullable(),
  createdVendor: z.boolean().default(false),
  /** The Vendors the order's research showed are other sellers. */
  vendorDistinctFrom: z.array(z.string()).default([]),
  distinctFromPurchases: z.array(z.string()).default([]),
});
const ORDER_OBSERVATIONS = "orderObservations";
const PRIVATE_PREPARATION_KEYS = new Set<string>([
  SOURCE_OWNER_OBSERVATIONS,
  ORDER_OBSERVATIONS,
]);
const recordedPreparation = preparePurchaseImportOut.extend({
  [SOURCE_OWNER_OBSERVATIONS]: z.array(sourceOwnerObservation).optional(),
  [ORDER_OBSERVATIONS]: z.array(orderObservation).optional(),
});

/**
 * Fence the retained Emails of a member's own import. A Mail import Run
 * instead imports only the Emails it admitted.
 */
async function fenceOwnMailSources(
  db: Database,
  scope: ImportScope,
  actor: ActorContext,
  mails: Iterable<RetainedMailSource | null | undefined>,
) {
  if (runPurposePolicy(scope.purpose).mailSources !== "owner") return [];
  return fenceStandaloneMailSources(db, {
    importRunId: scope.runId,
    ledgerPartyId: scope.ledgerPartyId,
    actorUserId: actor.userId,
    mails: [...mails].flatMap((mail) => (mail ? [mail] : [])),
  });
}

function importWrite<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
): Promise<T> {
  return householdWrite(db, work, {
    mode: inDelegatedPreparedImport() ? "queued" : undefined,
    onAdmissionBusy(cause) {
      throw createAppError(
        "IMPORT_WRITE_BUSY",
        "The household is busy. No import changes were saved by this attempt. Retry with the same operation id.",
        cause,
      );
    },
  });
}

async function inferLineRoles(
  db: Database,
  parsed: z.output<typeof preparePurchaseImportInput>,
  owner:
    | { runId: RunId }
    | { interactive: true; job: { kind: string; id: string } },
  decisionPort?: DecisionPort,
) {
  const inferred = new Map<string, ExpenseLineKind>();
  for (const order of parsed.orders) {
    for (const [position, line] of (
      order.extraction.candidate?.lines ?? []
    ).entries()) {
      if (line.lineKind !== "unclassified") continue;
      const lineId = order.lineIds[position] ?? position;
      const operation = `purchase-import.expense-line-role:${order.stableOrderId}:${lineId}`;
      const role = await decideExpenseLineRole(
        { name: line.title, cost: line.amount, notes: null },
        { db, ...owner, operation },
        decisionPort,
      );
      inferred.set(JSON.stringify([order.itemOperationId, position]), role);
    }
  }
  return inferred;
}

export async function preparePurchaseImport(
  db: Database,
  rawInput: PreparePurchaseImportInput,
  actor: ActorContext,
  decisionPort?: DecisionPort,
) {
  const parsed = preparePurchaseImportInput.parse(rawInput);
  const execution = parsed._runExecution;
  if (execution.runId || execution.run)
    return prepareInRun(
      db,
      parsed,
      await importRunScope(db, actor, execution),
      actor,
      decisionPort,
    );
  const clientKey = `purchase-import:${actor.userId}:${execution.operationId}`;
  const [existing] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.clientKey, clientKey));
  const runId = actor.runId ?? existing?.id;
  if (runId)
    return prepareInRun(
      db,
      parsed,
      await loadImportScope(db, runId, actor),
      actor,
      decisionPort,
    );

  // No Run exists to replay. Attribute any paid inference to the operation;
  // Run creation and the prepared receipt still commit together.
  if (
    parsed.orders.some((order) =>
      order.extraction.candidate?.lines.some(
        (line) => line.lineKind === "unclassified",
      ),
    ) &&
    !(await actorSnapshot(getDb(db), actor.userId)).ledgerPartyId
  )
    throw new ImportSourceUnavailable("Import run ownership is unavailable");
  const lines = await inferLineRoles(
    db,
    parsed,
    {
      interactive: true,
      job: { kind: "purchase-import.prepare", id: clientKey },
    },
    decisionPort,
  );
  return importWrite(db, async (transactionDb) => {
    const runId = await ensureRun(transactionDb, actor, {
      purpose: "file_import",
      trigger: "manual",
      status: "running",
      clientKey,
    });
    return prepareInRun(
      transactionDb,
      parsed,
      await loadImportScope(transactionDb, runId, actor),
      actor,
      decisionPort,
      lines,
    );
  });
}

async function prepareInRun(
  db: Database,
  parsed: z.output<typeof preparePurchaseImportInput>,
  scope: ImportScope,
  actor: ActorContext,
  decisionPort?: DecisionPort,
  inferred?: ReadonlyMap<string, ExpenseLineKind>,
) {
  assertRunCapability(scope.purpose, "prepare");
  if (actor.runId && parsed.orders.some((order) => order.purchaser))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Only a member's own session supplies purchaser evidence from a signed-in vendor account; omit purchaser.",
    );
  // Before the operation ledger: a nested attachment key and its stored form
  // are one source, so retries and the writer see a single identity.
  const input = {
    ...parsed,
    orders: await Promise.all(
      parsed.orders.map(async (order) => ({
        ...order,
        source: {
          ...order.source,
          externalKey: await canonicalMailSourceKey(
            db,
            scope.ledgerPartyId,
            order.source,
          ),
        },
      })),
    ),
  };
  return executeAtomicOperation(
    db,
    {
      runId: scope.runId,
      operationId: input._runExecution.operationId,
      kind: "prepare_purchase_import",
      // Only the orders: the envelope is not part of a preparation's identity.
      payload: input.orders,
      subject: "Preparation",
    },
    async (ledger) => {
      const recorded = await ledger.replay(getDb(db), preparePurchaseImportOut);
      if (recorded) return recorded;
      const prior = await priorPreparation(db, scope.runId, input.orders);
      if (prior) return prior;
      // Invalid keys or altered originals never reach paid source judgments.
      // The writer repeats these checks under its transaction after admission.
      if (scope.purpose === "mail_import")
        for (const order of input.orders)
          await readUnchangedMailSource(
            db,
            scope,
            order.source,
            order.evidenceChecksum,
          );
      await checkPiWriteScope(db);
      const admissions =
        scope.purpose === "mail_import"
          ? await prepareMailSourceAdmissions(
              db,
              scope.runId,
              input.orders.flatMap(({ source, via }) => {
                const { mailboxId, messageId } = parseMailSourceKey(
                  source.externalKey,
                );
                return (source.kind === "mail_message" ||
                  source.kind === "mail_attachment") &&
                  mailboxId &&
                  messageId
                  ? [{ mailboxId, messageId, via }]
                  : [];
              }),
              actor,
              decisionPort,
            )
          : [];
      const roles =
        inferred ??
        (await inferLineRoles(db, input, { runId: scope.runId }, decisionPort));
      return importWrite(db, async (transactionDb) => {
        const database = getDb(transactionDb);
        // Lock the Run before the operation: cancellation uses the same order.
        await database
          .select({ id: runTable.id })
          .from(runTable)
          .where(eq(runTable.id, scope.runId))
          .for("no key update");
        const replayed = await ledger.replay(
          database,
          preparePurchaseImportOut,
        );
        if (replayed) return replayed;
        await checkPiWriteScope(transactionDb);
        await assertLiveImportScope(transactionDb, actor, scope);
        // After replay: a completed prepare returns its recorded result even
        // once its Email is excluded or resolved.
        await applyMailSourceAdmissions(
          transactionDb,
          scope.runId,
          admissions,
          {
            requireAttribution: true,
          },
        );
        const retainedMail = await retainedMailSources(
          transactionDb,
          scope,
          input.orders,
        );
        for (const order of input.orders) {
          const mail = retainedMail.get(order);
          if (mail)
            await assertMemberDistinctForImport(transactionDb, {
              emailId: parseEntityId("email", mail.emailId),
              checksum: mail.rawChecksum,
              targetPurchaseId: order.targetPurchaseId
                ? parseEntityId(
                    "purchase",
                    await resolveOrThrow(
                      transactionDb,
                      "purchase",
                      order.targetPurchaseId,
                    ),
                  )
                : null,
            });
        }
        const sourceOwners = await fenceOwnMailSources(
          transactionDb,
          scope,
          actor,
          retainedMail.values(),
        );
        await ledger.start(database);

        const outputOrders = [];
        const sourceOrders = new Set<string>();
        /** Orders whose Vendor this preparation created. */
        const createdVendors = new Set<string>();
        for (const order of input.orders) {
          const { vendorId, vendorCandidates, createdVendor } =
            await preparedOrderVendor(
              transactionDb,
              order,
              scope,
              retainedMail.get(order),
              actor,
            );
          if (createdVendor) createdVendors.add(order.stableOrderId);
          claimDistinctSourceOrder(sourceOrders, order, vendorId);
          const primaryDocumentImageId = order.primaryDocumentImageId
            ? await resolveOrThrow(
                transactionDb,
                "image",
                order.primaryDocumentImageId,
              )
            : null;
          const screenshotImageId = order.screenshotImageId
            ? await resolveOrThrow(
                transactionDb,
                "image",
                order.screenshotImageId,
              )
            : null;
          const candidate = order.extraction.candidate;
          if (!candidate)
            throw new Error(
              "Unreadable imports cannot be prepared without a candidate",
            );
          const preparedCandidateLines = candidate.lines.map(
            (line, position) => {
              if (line.lineKind !== "unclassified") return line;
              const role = roles.get(
                JSON.stringify([order.itemOperationId, position]),
              )!;
              // A positive discount on a forward receipt still needs role review.
              if (
                role === "discount" &&
                line.amount !== null &&
                line.amount > 0 &&
                (candidate.printedGrandTotal === null ||
                  candidate.printedGrandTotal >= 0)
              )
                return line;
              return { ...line, lineKind: role };
            },
          );
          const linkedTarget =
            order.targetPurchaseId || candidate.orderId !== null
              ? null
              : await soleLinkedPurchase(
                  transactionDb,
                  retainedMail.get(order) ?? null,
                  vendorId,
                );
          const explicitTarget = order.targetPurchaseId
            ? await resolveOrThrow(
                transactionDb,
                "purchase",
                order.targetPurchaseId,
              )
            : (linkedTarget?.id ?? null);
          const orderedTarget = await reviewedVendorOrderOwner(
            transactionDb,
            { vendorId, orderId: candidate.orderId },
            explicitTarget,
          );
          const targetPurchaseId = explicitTarget ?? orderedTarget?.id ?? null;
          if (!targetPurchaseId)
            await assertExistingOrdersReviewed(transactionDb, {
              mail: retainedMail.get(order) ?? null,
              vendorId,
              candidate,
              distinctFrom: order.distinctFromPurchases ?? [],
              phase: "prepare",
            });
          const targetFingerprint = await computeTargetFingerprint(
            transactionDb,
            {
              ledgerPartyId: scope.ledgerPartyId,
              vendorId,
              sourceKind: order.source.kind,
              sourceExternalKey: order.source.externalKey,
              orderId: candidate.orderId,
              targetPurchaseId,
            },
          );
          const evidenceFingerprint = await computeEvidenceFingerprint({
            source: order.source,
            evidenceChecksum: order.evidenceChecksum,
            extractionRevision: order.extractionRevision,
            extraction: order.extraction,
            primaryDocumentImageId,
            screenshotImageId,
          });
          const [storedOrder] = await database
            .insert(importPreparedOrder)
            .values({
              runId: scope.runId,
              vendorId,
              prepareOperationId: input._runExecution.operationId,
              itemOperationId: order.itemOperationId,
              stableOrderId: order.stableOrderId,
              targetPurchaseId,
              sourceKind: order.source.kind,
              sourceExternalKey: order.source.externalKey,
              sourceChecksum: order.source.checksum,
              evidenceChecksum: order.evidenceChecksum,
              extractionRevision: order.extractionRevision,
              extraction: order.extraction,
              primaryDocumentImageId,
              screenshotImageId,
              targetFingerprint,
              evidenceFingerprint,
            })
            .returning({ id: importPreparedOrder.id });
          if (!storedOrder) throw new Error("Prepared order was not persisted");

          const outputLines = [];
          const preparedLines: (typeof importPreparedLine.$inferInsert)[] = [];
          const productCandidates = await prepareProductCandidates(
            transactionDb,
            vendorId,
            preparedCandidateLines,
          );
          const orderKey = sourceOrderKey({
            vendorId,
            orderId: candidate.orderId,
          });
          const previous = preparedCandidateLines.some(
            stableMerchandiseIdentity,
          )
            ? await priorOrderCaptures(transactionDb, scope.ledgerPartyId, [
                orderKey,
              ])
            : [];
          const sameCapture = previous.some((row) =>
            matchesOrderCapture(row, {
              orderKey,
              vendorId,
              sourceKind: order.source.kind,
              sourceExternalKey: order.source.externalKey,
              checksum: order.source.checksum,
              extraction: {
                ...order.extraction,
                candidate: { ...candidate, lines: preparedCandidateLines },
              },
              primaryDocumentImageId,
              screenshotImageId,
            }),
          );
          for (const [position, line] of preparedCandidateLines.entries()) {
            const stableLineId = order.lineIds[position];
            if (!stableLineId) throw new Error("Prepared line id is missing");
            const candidates = productCandidates.get(line) ?? [];
            const identifiers = Object.fromEntries(
              [
                line.sku ? ["sku", line.sku] : null,
                amazonAsin(line.productUrl)
                  ? ["asin", amazonAsin(line.productUrl)!]
                  : null,
                line.productUrl ? ["productUrl", line.productUrl] : null,
              ].filter((entry): entry is [string, string] => entry !== null),
            );
            preparedLines.push({
              preparedOrderId: storedOrder.id,
              stableLineId,
              position,
              line,
              identifiers,
              candidates,
            });
            outputLines.push({
              stableLineId,
              title: line.title,
              amount: line.amount,
              identifiers,
              candidates,
              requiresProductResolution:
                line.lineKind === "principal" &&
                !(sameCapture
                  ? stableMerchandiseIdentity(line)
                  : previous.length === 0 &&
                    targetPurchaseId === null &&
                    automaticProductChoice(
                      line,
                      candidates,
                      preparedCandidateLines,
                    )),
            });
          }
          if (preparedLines.length)
            await database.insert(importPreparedLine).values(preparedLines);
          outputOrders.push({
            targetPurchaseId:
              order.targetPurchaseId ??
              linkedTarget?.shortcode ??
              orderedTarget?.shortcode ??
              null,
            stableOrderId: order.stableOrderId,
            itemOperationId: order.itemOperationId,
            source: order.source,
            orderId: candidate.orderId,
            targetFingerprint,
            evidenceFingerprint,
            vendorCandidates,
            lines: outputLines,
          });
        }

        const result = preparePurchaseImportOut.parse({
          runId: scope.shortcode,
          operationId: input._runExecution.operationId,
          status: "running",
          orders: outputOrders,
        });
        await ledger.complete(
          database,
          recordedPreparation.parse({
            ...result,
            [SOURCE_OWNER_OBSERVATIONS]: sourceOwners.map((fence) => ({
              parentOrderMailId: fence.orderMailId,
              checksum: fence.checksum,
              holder: fence.holder,
            })),
            [ORDER_OBSERVATIONS]: input.orders.map((order) => {
              const mail = retainedMail.get(order);
              return {
                stableOrderId: order.stableOrderId,
                judgment:
                  admissions.find((row) => mail && row.mail.id === mail.id)
                    ?.judgment?.label ?? null,
                authenticated: order.purchaser ?? null,
                createdVendor: createdVendors.has(order.stableOrderId),
                vendorDistinctFrom: (order.vendor?.distinctFrom ?? []).map(
                  ({ vendorId }) => vendorId,
                ),
                distinctFromPurchases: order.distinctFromPurchases ?? [],
              };
            }),
          }),
        );
        if (scope.purpose === "file_import")
          await publishPreparedImport(transactionDb, scope.runId, result);
        return result;
      });
    },
  );
}

/**
 * A preparation an earlier prepare operation of this Run already recorded for
 * these items, such as a retried coordinator's repeat under a new operation id.
 * Identical orders read back that preparation (commit names its operation id);
 * any other overlap with prepared items is a conflict naming it.
 */
async function priorPreparation(
  db: Database,
  runId: RunId,
  orders: PreparePurchaseImportInput["orders"],
) {
  const database = getDb(db);
  const prepared = await database
    .select({
      prepareOperationId: importPreparedOrder.prepareOperationId,
      itemOperationId: importPreparedOrder.itemOperationId,
    })
    .from(importPreparedOrder)
    .where(
      and(
        eq(importPreparedOrder.runId, runId),
        inArray(
          importPreparedOrder.itemOperationId,
          orders.map((order) => order.itemOperationId),
        ),
      ),
    );
  const [first] = prepared;
  if (!first) return undefined;
  const operation = await readOperation(database, {
    runId,
    operationId: first.prepareOperationId,
  });
  if (
    prepared.length === orders.length &&
    prepared.every(
      (row) => row.prepareOperationId === first.prepareOperationId,
    ) &&
    operation?.state === "completed" &&
    operation.inputFingerprint === (await sha256Hex(JSON.stringify(orders)))
  )
    return preparePurchaseImportOut.parse(operation.result);
  throw createAppError(
    "PURCHASE_IMPORT_ITEM_PREPARED",
    `This Run already prepared ${prepared
      .map(
        (row) =>
          `itemOperationId ${row.itemOperationId} under prepare operation ${row.prepareOperationId}`,
      )
      .join(
        ", ",
      )} (${operation?.state ?? "unrecorded"}) with different orders. Commit that preparation by its prepareOperationId, or prepare changed evidence under new itemOperationIds.`,
  );
}

/**
 * Move each Email this commit imported off the ended Run that left it
 * unresolved, with a checksum-scoped transfer receipt on that Run naming this
 * import. Returns the Runs released. The commit's transaction holds each Run
 * and Email lock, and a later failure rolls the release back with it.
 */
async function transferImportedMailSources(
  db: Database,
  importRunId: RunId,
  commitOperationId: string,
  sources: readonly (StandaloneMailSourceFence & {
    holder: NonNullable<StandaloneMailSourceFence["holder"]>;
  })[],
) {
  const byRun = new Map<RunId, typeof sources>();
  for (const source of sources)
    byRun.set(source.holder.runId, [
      ...(byRun.get(source.holder.runId) ?? []),
      source,
    ]);
  await withTransaction(db, async (tx) => {
    for (const [holderRunId, held] of byRun) {
      for (const source of held) {
        const assigned = await tx
          .update(emailTable)
          .set({ runId: importRunId })
          .where(
            and(
              eq(emailTable.id, emailId.parse(source.emailId)),
              eq(emailTable.runId, holderRunId),
              eq(emailTable.checksum, source.checksum),
              eq(emailTable.status, source.holder.sourceStatus),
            ),
          )
          .returning({ id: emailTable.id });
        if (assigned.length !== 1)
          throw createAppError(
            "MAIL_EVIDENCE_STALE",
            "Email ownership changed while importing; read it again and retry.",
          );
      }
      await emitEmailRunAssignment(
        tx,
        held.map((source) => source.emailId),
      );
      const receipt = mailSourceTransferReceipt.parse({
        toRunId: importRunId,
        sources: held.map((source) => ({
          orderMailId: source.orderMailId,
          checksum: source.checksum,
        })),
      });
      await insertOperation(tx, {
        runId: holderRunId,
        operationId: `standalone-transfer:${importRunId}:${commitOperationId}`,
        kind: MAIL_SOURCE_TRANSFER_OPERATION,
        inputFingerprint: await sha256Hex(JSON.stringify(receipt)),
        state: "completed",
        result: receipt,
      });
    }
  });
  return [...byRun.keys()];
}

const log = createLogger("purchase-import");

async function finalizeReviewRun(
  db: Database,
  runId: RunId,
  operationId: string,
) {
  const key = { runId, operationId };
  const [run] = await getDb(db)
    .select({ status: runTable.status })
    .from(runTable)
    .where(eq(runTable.id, runId));
  if (run?.status === "running")
    await auditAllImportBatches(db, {
      runId,
      operationId: `${operationId}:required-audit`,
    });
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const [current] = await tx
      .select({ status: runTable.status })
      .from(runTable)
      .where(eq(runTable.id, runId))
      .for("no key update");
    const operation = await readOperation(tx, key, { forUpdate: true });
    const receipt = recordedCommit.parse(operation?.result);
    if (current?.status !== "running" || !receipt.requiresReview)
      return commitPurchaseImportOut.parse(receipt);

    // Count the same rows Run reads use, including audit findings about an Expense.
    const counts = await tx
      .select({ purchaseId: purchase.shortcode, count: count() })
      .from(runFinding)
      .leftJoin(
        expense,
        and(
          eq(runFinding.entityKind, runFindingEntity.enum.expense),
          eq(runFinding.entityId, expense.id),
        ),
      )
      .innerJoin(
        purchase,
        or(
          eq(purchase.id, expense.purchaseId),
          and(
            eq(runFinding.entityKind, runFindingEntity.enum.purchase),
            eq(runFinding.entityId, purchase.id),
          ),
        ),
      )
      .where(eq(runFinding.runId, runId))
      .groupBy(purchase.shortcode);
    const result = commitPurchaseImportOut.parse({
      ...receipt,
      status: "needs_review",
      items: receipt.items.map((item) => ({
        ...item,
        findingCount:
          item.outcome === "replayed"
            ? 0
            : (counts.find((row) => row.purchaseId === item.purchaseId)
                ?.count ?? item.findingCount),
      })),
    });
    await setOperationResult(tx, key, {
      ...receipt,
      ...result,
      requiresReview: false,
    });
    await tx
      .update(runTable)
      .set({
        status: "needs_review",
        auditedAt: new Date(),
        endedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(runTable.id, runId));
    await (
      await import("~/server/kernel/api")
    ).emitWrites(databaseForTransaction(tx), {
      table: runTable,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "updatedAt"],
    });
    return result;
  });
}

/**
 * A recorded commit result. `requiresReview` marks an audit still owed, so
 * replay can finalize review without booking the order again.
 */
const recordedCommit = commitPurchaseImportOut.extend({
  requiresReview: z.boolean().default(false),
  auditIds: z.array(z.string()).default([]),
});

type CommittedImport = {
  result: z.infer<typeof commitPurchaseImportOut>;
  requiresReview: boolean;
  createdProductIds: ProductId[];
  thumbnailWork: Parameters<typeof attachOrderLineThumbnails>[1][];
};

export async function commitPurchaseImport(
  db: Database,
  rawInput: CommitPurchaseImportInput,
  actor: ActorContext,
  _decisionPort?: DecisionPort,
  hooks?: {
    /** `runId` is the import Run that committed, which owns their follow-up. */
    onProductsCreated?: (ids: ProductId[], runId: RunId) => Promise<void>;
  },
) {
  if (boundTransaction(db))
    throw new Error(
      "Prepared imports must start outside the database write transaction",
    );
  const input = commitPurchaseImportInput.parse(rawInput);
  const scope = await importRunScope(db, actor, input._runExecution);
  assertRunCapability(scope.purpose, "commit_purchase_import");
  const transactionResult = await executeAtomicOperation<CommittedImport>(
    db,
    {
      runId: scope.runId,
      operationId: input._runExecution.operationId,
      kind: "commit_purchase_import",
      payload: operationArgs(input),
      subject: "Commit",
      recordFailure: inDelegatedPreparedImport()
        ? undefined
        : scope.purpose === "file_import"
          ? (tx) => publishPreparedImport(tx, scope.runId, null)
          : true,
    },
    async (ledger) => {
      const replayed = await ledger.replay(getDb(db), recordedCommit);
      if (replayed)
        return {
          result: commitPurchaseImportOut.parse(replayed),
          requiresReview: replayed.requiresReview,
          createdProductIds: [],
          thumbnailWork: [],
        };
      if (scope.status !== "running")
        throw new Error(`Purchase import run is fenced in ${scope.status}`);
      await checkPiWriteScope(db);
      const preparedAttachments = new Map<
        string,
        PreparedMailAttachmentDecisions
      >();
      /** Each Email's compact HTML text, for the purchaser check. */
      const purchaserHtml = new Map<string, string | null>();
      const purchaserMailboxes = new Set<string>();
      for (const { order } of await loadPreparation(
        db,
        scope.runId,
        input.prepareOperationId,
      )) {
        const mail = await retainedMailSource(
          db,
          scope,
          {
            kind: importSourceKind.parse(order.sourceKind),
            externalKey: order.sourceExternalKey,
            checksum: order.sourceChecksum,
          },
          order.evidenceChecksum,
        );
        if (mail && !preparedAttachments.has(mail.id)) {
          preparedAttachments.set(
            mail.id,
            await prepareMailAttachmentDecisions(
              db,
              mail,
              { ...actor, runId: scope.runId },
              _decisionPort,
            ),
          );
          purchaserHtml.set(mail.id, mailJudgmentEvidence(mail).htmlText);
          purchaserMailboxes.add(mail.mailboxId);
        }
      }
      // Owner evidence reads Gmail profiles: before the gate, never under it.
      const ownerContext: MailOwnerContext | null = preparedAttachments.size
        ? await readMailOwnerEvidence(db, {
            ledgerPartyId: scope.ledgerPartyId,
            mailboxIds: [...purchaserMailboxes],
          })
        : null;
      return importWrite(db, async (database) => {
        // Cancellation locks the Run before the operation row too.
        await getDb(database)
          .select({ id: runTable.id })
          .from(runTable)
          .where(eq(runTable.id, scope.runId))
          .for("no key update");
        const replay = await ledger.replay(getDb(database), recordedCommit, {
          forUpdate: true,
        });
        if (replay)
          return {
            result: commitPurchaseImportOut.parse(replay),
            requiresReview: replay.requiresReview,
            createdProductIds: [],
            thumbnailWork: [],
          };
        await checkPiWriteScope(database);
        await assertLiveImportScope(database, actor, scope);
        const recorded = await readOperation(getDb(database), {
          runId: scope.runId,
          operationId: input.prepareOperationId,
        });
        if (
          recorded?.kind !== "prepare_purchase_import" ||
          recorded.state !== "completed"
        )
          throw new Error("Prepared import was not completed");
        const publicPreparation = preparePurchaseImportOut.parse(
          recorded.result,
        );
        const recordedPrivate = recordedPreparation.parse(recorded.result);
        const observedOwners = recordedPrivate[SOURCE_OWNER_OBSERVATIONS];
        const observedOrders = recordedPrivate[ORDER_OBSERVATIONS] ?? [];
        /** Emails this commit takes over from the ended Run that held them. */
        const takeovers = new Map<
          string,
          StandaloneMailSourceFence & {
            holder: NonNullable<StandaloneMailSourceFence["holder"]>;
          }
        >();
        /**
         * Every retained Email is fenced again under this transaction's locks
         * and must still read as prepare observed it. A preparation recorded
         * without observations commits only an Email no Run holds.
         */
        async function fencePreparedMailSources() {
          for (const { order } of stored) {
            const mail = await retainedMailSource(
              database,
              scope,
              {
                kind: importSourceKind.parse(order.sourceKind),
                externalKey: order.sourceExternalKey,
                checksum: order.sourceChecksum,
              },
              order.evidenceChecksum,
            );
            if (mail)
              await assertMemberDistinctForImport(database, {
                emailId: parseEntityId("email", mail.emailId),
                checksum: mail.rawChecksum,
                targetPurchaseId: order.targetPurchaseId,
              });
            mailSources.set(order.id, mail);
          }
          for (const fence of await fenceOwnMailSources(
            database,
            scope,
            actor,
            mailSources.values(),
          )) {
            const observed = observedOwners?.find(
              (row) => row.parentOrderMailId === fence.orderMailId,
            );
            const unchanged = observed
              ? observed.checksum === fence.checksum &&
                (observed.holder?.runId ?? null) ===
                  (fence.holder?.runId ?? null) &&
                observed.holder?.ownerStatus === fence.holder?.ownerStatus &&
                observed.holder?.sourceStatus === fence.holder?.sourceStatus
              : fence.holder === null;
            if (!unchanged)
              throw createAppError(
                "MAIL_EVIDENCE_STALE",
                "Email ownership changed since this import was prepared; prepare it again under a new operation id and new itemOperationIds.",
              );
            if (fence.holder)
              takeovers.set(fence.orderMailId, {
                ...fence,
                holder: fence.holder,
              });
          }
        }
        const stored = await loadPreparation(
          database,
          scope.runId,
          input.prepareOperationId,
        );
        const mailSources = new Map<string, RetainedMailSource | null>();
        const retainedProductReviews = new Set<string>();
        const acceptedReplayObservations = new Set<string>();
        const createdProductIds = new Set<ProductId>();
        const evidence: Array<
          Parameters<typeof appendOrderEvidence>[1][number]
        > = [];
        /** Each mail order's proven purchaser, by prepared order id. */
        const purchaserParties = new Map<string, LedgerPartyId>();
        const standingPurchasers = new Map<string, string>();
        // oxlint-disable-next-line complexity -- order, purchaser and replay checks precede every accepted evidence write.
        async function loadPreparedEvidence() {
          const batchReceipts: BatchReceipt[] = [];
          for (const { order, lines } of stored) {
            const vendorId = order.vendorId ?? scope.vendorId;
            if (!vendorId)
              throw new Error("Prepared purchase import order has no Vendor");
            const [liveVendor] = await getDb(database)
              .select({ id: vendor.id })
              .from(vendor)
              .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
              .limit(1);
            if (!liveVendor)
              throw new Error(
                "The prepared order's Vendor was deleted or merged; prepare it again.",
              );
            if (
              observedOrders.find(
                (row) => row.stableOrderId === order.stableOrderId,
              )?.createdVendor
            )
              await assertCreatedVendorIdentity(
                database,
                vendorId,
                observedOrders.find(
                  (row) => row.stableOrderId === order.stableOrderId,
                )?.vendorDistinctFrom ?? [],
              );
            if (
              scope.purpose === "mail_import" &&
              scope.vendorId &&
              vendorId !== scope.vendorId
            )
              throw new Error(
                "This Mail import is limited to its selected Vendor.",
              );
            const source = {
              kind: importSourceKind.parse(order.sourceKind),
              externalKey: order.sourceExternalKey,
              checksum: order.sourceChecksum,
            };
            const mail = mailSources.get(order.id) ?? null;
            const extraction = importExtractionOutcome.parse(order.extraction);
            if (!extraction.candidate)
              throw new Error(
                "Prepared purchase import order has no candidate",
              );
            const targetFingerprint = await computeTargetFingerprint(database, {
              ledgerPartyId: scope.ledgerPartyId,
              vendorId,
              sourceKind: source.kind,
              sourceExternalKey: source.externalKey,
              orderId: extraction.candidate.orderId,
              targetPurchaseId: order.targetPurchaseId,
            });
            const evidenceFingerprint = await computeEvidenceFingerprint({
              source,
              evidenceChecksum: order.evidenceChecksum,
              extractionRevision: order.extractionRevision,
              extraction,
              primaryDocumentImageId: order.primaryDocumentImageId,
              screenshotImageId: order.screenshotImageId,
            });
            if (
              targetFingerprint !== order.targetFingerprint ||
              evidenceFingerprint !== order.evidenceFingerprint
            )
              throw new Error(
                "Prepared target or evidence changed before commit",
              );
            // A Purchase that may hold this order and appeared since
            // preparation (another Email's commit, a reopened wait's import).
            if (!order.targetPurchaseId)
              await assertExistingOrdersReviewed(database, {
                mail,
                vendorId,
                candidate: extraction.candidate,
                distinctFrom:
                  observedOrders.find(
                    (row) => row.stableOrderId === order.stableOrderId,
                  )?.distinctFromPurchases ?? [],
                phase: "commit",
                batch: batchReceipts,
                stableOrderId: order.stableOrderId,
              });
            const orderKey = sourceOrderKey({
              vendorId,
              orderId: extraction.candidate.orderId,
            });
            const retainedOrder = await resolveImportSourceOrder(
              getDb(database),
              {
                ledgerPartyId: scope.ledgerPartyId,
                kind: source.kind,
                externalKey: source.externalKey,
                orderKey,
                vendorId,
              },
              { lock: "update", writable: true },
            );
            const retainedObservationId = retainedOrder
              ? (retainedOrder.association.acceptedObservationId ??
                (await withTransaction(database, async (tx) =>
                  (
                    await import("~/server/domains/purchase-import/repo/reconciliation-observations")
                  ).promoteHistoricalAcceptedObservation(
                    tx,
                    retainedOrder.association.id,
                  ),
                )))
              : null;
            if (retainedOrder && retainedObservationId)
              retainedOrder.association.acceptedObservationId =
                retainedObservationId;
            const [retainedOriginal] = retainedObservationId
              ? await getDb(database)
                  .select()
                  .from(sourceOrderObservation)
                  .where(eq(sourceOrderObservation.id, retainedObservationId))
              : [];
            if (
              retainedOriginal &&
              !(await (
                await import("~/server/domains/purchase-import/repo/reconciliation-observations")
              ).sourceObservationIdentityMatches(
                getDb(database),
                "vendor",
                retainedOriginal.vendorId,
                vendorId,
              ))
            )
              throw new Error(
                "The accepted source and prepared Vendor have different identities",
              );
            // The same bytes this member's accepted source already holds,
            // with its canonical Purchase live, only verify: no new binding
            // or attribution write, so no fresh purchaser proof.
            const [exactReplay] = mail
              ? (
                  await getDb(database).execute<{
                    vendorAccountId: string | null;
                  }>(sql`
                    SELECT p."vendorAccountId" FROM ${acceptedOrdersForEmailSql(
                      sql`${mail.emailId}::uuid`,
                      sql`${scope.ledgerPartyId}::uuid`,
                    )} accepted
                    JOIN ${purchase} p ON p.id = accepted."boundPurchaseId"
                    WHERE accepted.checksum = ${source.checksum}
                      AND accepted."sourceKind" = ${source.kind}
                      AND accepted."sourceExternalKey" = ${source.externalKey}
                      AND accepted."vendorId" = ${vendorId}::uuid
                    LIMIT 1`)
                ).rows
              : [];
            // Mail binds only the member its evidence proves bought the
            // order; a Run-supplied account must be that member's.
            const purchaser = observedOrders.find(
              (row) => row.stableOrderId === order.stableOrderId,
            );
            const proof =
              mail && !exactReplay
                ? await readPurchaserProof(database, {
                    vendorId,
                    sourcePartyId: scope.ledgerPartyId,
                    mail,
                    htmlText: purchaserHtml.get(mail.id) ?? null,
                    owner: ownerContext,
                    judgment: purchaser?.judgment ?? null,
                    session:
                      purchaser?.authenticated && !actor.runId
                        ? {
                            partyId: scope.ledgerPartyId,
                            url: purchaser.authenticated.url,
                            quote: purchaser.authenticated.quote,
                          }
                        : null,
                    orderId: extraction.candidate.orderId,
                    allowStanding:
                      [...mailSources.values()].filter(
                        (source) => source?.id === mail.id,
                      ).length === 1,
                    email: {
                      emailId: mail.emailId,
                      checksum: mail.rawChecksum,
                    },
                  })
                : null;
            const binding = proof
              ? await assertPurchaserBinding(database, {
                  vendorId,
                  actorUserId: actor.userId,
                  accountId: scope.vendorAccountId,
                  proof,
                })
              : null;
            if (
              binding &&
              proof &&
              "basis" in proof &&
              proof.basis === "standing_vendor_account"
            )
              standingPurchasers.set(order.id, binding.accountId);
            if (binding) {
              await assertTargetOwnedBy(database, {
                vendorId,
                orderId: extraction.candidate.orderId,
                targetPurchaseId: order.targetPurchaseId,
                partyId: binding.partyId,
              });
              purchaserParties.set(order.id, binding.partyId);
            }
            const vendorAccountId = binding
              ? binding.accountId
              : exactReplay
                ? exactReplay.vendorAccountId
                  ? parseEntityId("vendorAccount", exactReplay.vendorAccountId)
                  : null
                : scope.vendorAccountId
                  ? await runVendorAccountFor(database, {
                      accountId: scope.vendorAccountId,
                      vendorId,
                      ledgerPartyId: scope.ledgerPartyId,
                    })
                  : null;
            if (retainedOrder) retainedProductReviews.add(order.stableOrderId);
            const evidenceVendorId = retainedOriginal?.vendorId ?? vendorId;
            if (
              retainedOrder &&
              retainedOriginal &&
              retainedOriginal.ledgerPartyId === scope.ledgerPartyId
            ) {
              await (
                await import("~/server/domains/purchase-import/repo/reconciliation-observations")
              ).acceptedSourceExtraction(
                getDb(database),
                retainedOrder.association,
              );
              acceptedReplayObservations.add(retainedOriginal.id);
            }
            evidence.push({
              ...(retainedOrder
                ? {
                    retainedSubject: {
                      sourceClaimId: retainedOrder.association.sourceClaimId,
                      purchaseId: retainedOrder.association.purchaseId,
                    },
                  }
                : {}),
              orderKey: retainedOrder?.association.orderKey ?? orderKey,
              emailId: mail?.emailId,
              input: importWriterInput.parse({
                runId: scope.runId,
                ledgerPartyId: scope.ledgerPartyId,
                vendorId: evidenceVendorId,
                vendorAccountId,
                source,
                extraction: {
                  ...extraction,
                  candidate: {
                    ...extraction.candidate,
                    lines: extraction.candidate.lines.map((line, index) => {
                      const prepared = lines.find(
                        (row) => row.position === index,
                      );
                      if (!prepared)
                        throw new Error(`Prepared line ${index} is missing`);
                      return {
                        ...line,
                        lineKind: extractedPurchaseLine.parse(prepared.line)
                          .lineKind,
                      };
                    }),
                  },
                },
                primaryDocumentImageId: order.primaryDocumentImageId,
                screenshotImageId: order.screenshotImageId,
              }),
            });
          }
        }
        await fencePreparedMailSources();
        await loadPreparedEvidence();
        const resolutionIds = new Set(
          input.resolutions.map((row) =>
            JSON.stringify([row.stableOrderId, row.stableLineId]),
          ),
        );
        if (resolutionIds.size !== input.resolutions.length)
          throw new Error("Product resolutions contain duplicate line ids");
        const preparedLineIds = new Set<string>();
        for (const { order, lines } of stored)
          for (const line of lines)
            preparedLineIds.add(
              JSON.stringify([order.stableOrderId, line.stableLineId]),
            );
        if ([...resolutionIds].some((id) => !preparedLineIds.has(id)))
          throw new Error("Product resolutions name an unknown prepared line");
        await ledger.start(getDb(database));
        const previousOrders = await priorOrderCaptures(
          database,
          scope.ledgerPartyId,
          evidence.map((row) => row.orderKey),
        );
        const preparedProducts = new Map<
          string,
          Map<number, import("@cubby/schemas/identifiers").ProductId>
        >();
        const preparedCatalogProducts = new Map<
          string,
          Map<number, import("@cubby/schemas/identifiers").ProductId>
        >();
        const preparedExpenseBindings = new Map<
          string,
          Map<
            number,
            import("~/server/domains/purchase-import/policy/import-lines").ExistingExpenseSnapshot
          >
        >();
        async function resolvePreparedProducts() {
          for (const [index, storedOrder] of stored.entries()) {
            const prepared = {
              stableOrderId: storedOrder.order.stableOrderId,
            };
            const capture = evidence[index];
            if (!capture)
              throw new Error("The prepared source capture is missing");
            if (previousOrders.some((row) => row.orderKey === capture.orderKey))
              retainedProductReviews.add(prepared.stableOrderId);
            const { resolvePreparedImportProducts } =
              await import("~/server/domains/purchase-import/repo/writer");
            const productVendorId =
              storedOrder.order.vendorId ?? scope.vendorId;
            if (!productVendorId)
              throw new Error("The prepared Product Vendor is missing");
            const lines = storedOrder.lines.map((row) => ({
              row,
              line: extractedPurchaseLine.parse(row.line),
            }));
            const sourceLines = lines.map(({ line }) => line);
            const automaticIds = new Set<string>();
            const choices = new Map(
              input.resolutions
                .filter(
                  ({ stableOrderId }) =>
                    stableOrderId === prepared.stableOrderId,
                )
                .map(({ stableLineId, resolution }) => [
                  stableLineId,
                  resolution,
                ]),
            );
            const priorOrder = retainedProductReviews.has(
              prepared.stableOrderId,
            );
            const retainedCapture = priorOrder
              ? previousOrders.find((row) =>
                  matchesOrderCapture(row, {
                    orderKey: capture.orderKey,
                    vendorId: productVendorId,
                    sourceKind: capture.input.source.kind,
                    sourceExternalKey: capture.input.source.externalKey,
                    checksum: capture.input.source.checksum,
                    extraction: capture.input.extraction,
                    primaryDocumentImageId:
                      capture.input.primaryDocumentImageId,
                    screenshotImageId: capture.input.screenshotImageId,
                  }),
                )
              : undefined;
            const omitted = lines.filter(
              ({ row, line }) =>
                line.lineKind === "principal" && !choices.has(row.stableLineId),
            );
            const reviewedKeys = new Set(
              lines
                .filter(({ row }) => choices.has(row.stableLineId))
                .map(({ line }) => lineExternalIdentity(line, "")),
            );
            const liveCandidates =
              !priorOrder && !storedOrder.order.targetPurchaseId
                ? await prepareProductCandidates(
                    database,
                    productVendorId,
                    omitted.flatMap(({ line }) => {
                      const key = stableMerchandiseIdentity(line);
                      return key && !reviewedKeys.has(key) ? [line] : [];
                    }),
                  )
                : new Map<
                    ExtractedPurchaseLine,
                    ReturnType<typeof rankProductCandidates>
                  >();
            for (const { row, line } of omitted) {
              if (retainedCapture && stableMerchandiseIdentity(line)) continue;
              const candidates = liveCandidates.get(line);
              const automatic =
                candidates &&
                automaticProductChoice(line, candidates, sourceLines);
              if (!automatic)
                throw new Error(
                  `Missing product resolution for ${prepared.stableOrderId}/${row.stableLineId}. Review the current Product candidates before retrying.`,
                );
              choices.set(row.stableLineId, automatic);
              automaticIds.add(row.stableLineId);
            }
            const resolved = await resolvePreparedImportProducts(
              database,
              productVendorId,
              lines.flatMap(({ row, line }) => {
                const resolution = choices.get(row.stableLineId);
                return resolution
                  ? [
                      {
                        lineIndex: row.position,
                        line,
                        resolution,
                        automatic: automaticIds.has(row.stableLineId),
                      },
                    ]
                  : [];
              }),
              !priorOrder,
              actorInRun(actor, scope.runId),
              { purchaseId: storedOrder.order.targetPurchaseId, capture },
            );
            for (const id of resolved.createdProductIds)
              createdProductIds.add(id);
            preparedProducts.set(
              prepared.stableOrderId,
              resolved.sourceProducts,
            );
            preparedCatalogProducts.set(
              prepared.stableOrderId,
              resolved.products,
            );
            preparedExpenseBindings.set(
              prepared.stableOrderId,
              resolved.matchedExpenses,
            );
            if (resolved.sourceProducts.size) {
              const bindings = new Map(resolved.sourceProducts);
              for (const { row, line } of omitted) {
                if (choices.has(row.stableLineId) || !retainedCapture) continue;
                const held = retainedCapture.productBindings.find(
                  ({ lineIndex }) => lineIndex === row.position,
                )?.productId;
                if (held && stableMerchandiseIdentity(line))
                  bindings.set(row.position, parseEntityId("product", held));
              }
              capture.input.productResolutions = [...bindings].map(
                ([lineIndex, productId]) => ({
                  kind: "existing",
                  lineIndex,
                  productId,
                }),
              );
            }
          }
        }
        await resolvePreparedProducts();
        const observations = await appendOrderEvidence(database, evidence);
        const preparation = {
          acceptedOrders: stored.map(({ order, lines }, index) => {
            const observation = observations[index];
            if (
              !observation ||
              observation.checksum !== order.sourceChecksum ||
              observation.orderKey !== evidence[index]?.orderKey ||
              observation.vendorId !== evidence[index]?.input.vendorId
            )
              throw new Error("Accepted extraction is missing");
            return {
              stableOrderId: order.stableOrderId,
              observationId: observation.id,
              lineIds: lines.map((row) => row.stableLineId),
              targetPurchaseId: order.targetPurchaseId,
              vendorAccountId: evidence[index]?.input.vendorAccountId ?? null,
            };
          }),
        };
        if (
          publicPreparation.orders.length !== preparation.acceptedOrders.length
        )
          throw new Error("Prepared order roster changed before commit");
        const boundBefore = await getDb(database)
          .select({
            id: acceptedOrders.id,
            purchaseId: acceptedOrders.purchaseId,
          })
          .from(acceptedOrders)
          .where(
            inArray(
              acceptedOrders.id,
              observations.map((row) => row.id),
            ),
          );
        const {
          prepareDeletedPurchaseReimport,
          verifyDeletedPurchaseReimport,
        } =
          await import("~/server/domains/purchase-import/repo/deleted-purchase-reimport");
        const reimports = await prepareDeletedPurchaseReimport(
          database,
          observations.filter(
            (row) => !boundBefore.some((bound) => bound.id === row.id),
          ),
        );
        const decisions: Array<Parameters<typeof decide>[2][number]> = [
          ...reimports.decisions,
        ];
        const projectId = input.defaultProjectId
          ? await resolveOrThrow(database, "project", input.defaultProjectId)
          : undefined;
        async function retainPreparedDecisions() {
          for (const prepared of preparation.acceptedOrders) {
            const observation = observations.find(
              (row) => row.id === prepared.observationId,
            )!;
            const event = orderEventKey(observation);
            const scopes = [
              { kind: "purchaseEvent", key: event },
              ...orderPaymentKeys(observation).map((key) => ({
                kind: "purchaseEvent",
                key,
              })),
            ];
            const subject = `purchaseEvent:${event}`;
            if (
              prepared.targetPurchaseId &&
              !boundBefore.some(
                (row) =>
                  row.id === observation.id &&
                  row.purchaseId === prepared.targetPurchaseId,
              )
            )
              decisions.push({
                channel: "assignment" as const,
                kind: "set" as const,
                subject: event,
                field: "purchaseId",
                value: prepared.targetPurchaseId,
                scopes,
              });
            for (const [field, value] of Object.entries({
              vendorAccountId: prepared.vendorAccountId ?? undefined,
              defaultTrade: input.defaultTrade,
              defaultProjectId: projectId,
            }))
              if (value !== undefined)
                decisions.push({
                  channel: "assignment" as const,
                  kind: "set" as const,
                  subject,
                  field,
                  value,
                  scopes,
                });
            const choices = input.resolutions.filter(
              (row) => row.stableOrderId === prepared.stableOrderId,
            );
            const products = preparedProducts.get(prepared.stableOrderId);
            if (!products)
              throw new Error("The prepared Product resolution is missing");
            for (const choice of choices) {
              const index = prepared.lineIds.indexOf(choice.stableLineId);
              if (index < 0) throw new Error("Unknown prepared line");
              const resolution = choice.resolution;
              const productId = products.get(index);
              const value = productId
                ? { kind: "existing", productId }
                : resolution;
              const recordedExpense = preparedExpenseBindings
                .get(prepared.stableOrderId)
                ?.get(index);
              if (recordedExpense && productId) {
                const savedLine = stored
                  .find(
                    ({ order }) =>
                      order.stableOrderId === prepared.stableOrderId,
                  )
                  ?.lines.find((line) => line.position === index);
                if (!savedLine)
                  throw new Error("The matched prepared line is missing");
                const line = extractedPurchaseLine.parse(savedLine.line);
                for (const [field, assigned] of Object.entries({
                  productId,
                  productQuantity:
                    line.quantity ?? recordedExpense.productQuantity ?? 1,
                }))
                  decisions.push({
                    channel: "assignment" as const,
                    kind: "set" as const,
                    subject: recordSubject("expense", recordedExpense.id),
                    field,
                    value: assigned,
                    scopes,
                  });
                decisions.push({
                  channel: "assignment" as const,
                  kind: "set" as const,
                  subject,
                  field: `line-record:${observation.productBindings.find((row) => row.lineIndex === index)?.stableLineId ?? index}`,
                  value: recordedExpense.id,
                  scopes,
                });
              }
              decisions.push({
                channel: "assignment" as const,
                kind: "set" as const,
                subject,
                field: `line:${observation.productBindings.find((row) => row.lineIndex === index)?.stableLineId ?? index}`,
                value,
                scopes,
              });
            }
          }
        }
        await retainPreparedDecisions();
        const previousChoices = decisions.length
          ? await getDb(database).execute<{
              subject: string;
              field: string;
              kind: string;
              value: unknown;
            }>(sql`SELECT DISTINCT ON (subject,slot) subject,field,kind,value FROM "Decision"
          WHERE channel=${decisionChannel.enum.assignment} AND subject=ANY(${textArrayParam([...new Set(decisions.map((row) => row.subject))])})
          ORDER BY subject,slot,at DESC,id DESC`)
          : { rows: [] };
        const changedSubjects = new Set(
          decisions
            .filter(
              (choice) =>
                !previousChoices.rows.some(
                  (held) =>
                    held.subject === choice.subject &&
                    held.field === choice.field &&
                    held.kind === choice.kind &&
                    canonicalJson(jsonSnapshot.parse(held.value)) ===
                      canonicalJson(jsonSnapshot.parse(choice.value)),
                ),
            )
            .map((row) => row.subject),
        );
        const retainedFacts = new Set(
          (
            await getDb(database)
              .select({ id: sourceOrderObservation.id })
              .from(sourceOrderObservation)
              .where(
                and(
                  inArray(
                    sourceOrderObservation.id,
                    observations.map((row) => row.id),
                  ),
                  sql`${sourceOrderObservation.createdAt} < transaction_timestamp()`,
                ),
              )
          ).map((row) => row.id),
        );
        // A successful command receipt proves acceptance independently of a
        // later held proposal. Ambiguous preparation handles prove nothing.
        const acceptedCaptures = await getDb(database).execute<{
          id: string;
        }>(sql`
          SELECT DISTINCT observation.id FROM "SourceOrderObservation" observation
          JOIN "ImportPreparedOrder" prepared ON prepared."runId"=observation."runId"
            AND prepared."vendorId"=observation."vendorId"
            AND prepared."sourceKind"=observation."sourceKind"
            AND prepared."sourceExternalKey"=observation."sourceExternalKey"
            AND prepared."sourceChecksum"=observation.checksum
            AND prepared.extraction=observation.extraction
            AND prepared."primaryDocumentImageId" IS NOT DISTINCT FROM observation."primaryDocumentImageId"
            AND prepared."screenshotImageId" IS NOT DISTINCT FROM observation."screenshotImageId"
          JOIN "RunOperation" operation ON operation."runId"=prepared."runId"
            AND operation.kind='commit_purchase_import' AND operation.state=${sqlEnumConstant(importOperationStatusOut.shape.state, importOperationStatusOut.shape.state.enum.completed)}
            AND operation."completedAt">=prepared."createdAt"
          CROSS JOIN LATERAL jsonb_array_elements(operation.result->'items') item
          WHERE observation.id=ANY(${textArrayParam(observations.map((row) => row.id))}::uuid[])
            AND item->>'stableOrderId'=prepared."stableOrderId"
            AND item->>'outcome' IN (${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.created)},${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.updated)},${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.replayed)})
            AND NOT EXISTS (SELECT 1 FROM "ImportPreparedOrder" other
              WHERE other."runId"=prepared."runId" AND other."stableOrderId"=prepared."stableOrderId"
                AND other.id<>prepared.id)`);
        for (const row of acceptedCaptures.rows)
          acceptedReplayObservations.add(row.id);
        await decide(database, actor, decisions);
        const { result: outcomes, auditIds } = await (
          await import("~/server/generic/audit-log/repo/audit-receipts")
        ).withAuditReceipts(() => settleOrderEvidence(database, observations));
        await verifyDeletedPurchaseReimport(database, reimports.proofs);
        if (input.defaultTrade === undefined) {
          const createdExpenses = await getDb(database)
            .select({ id: expense.id })
            .from(expense)
            .innerJoin(
              recordKey,
              and(
                eq(recordKey.entityId, expense.id),
                eq(recordKey.entity, "expense"),
                inArray(recordKey.scopeKey, [
                  ...new Set(outcomes.map((row) => row.scope.key)),
                ]),
              ),
            )
            .where(sql`${expense.createdAt} >= transaction_timestamp()`);
          if (createdExpenses.length)
            await updatePurchaseEventWhere(
              database,
              "expense",
              { trade: "other" },
              planFallbackExpenses(createdExpenses.map((row) => row.id)).where,
            );
        }
        const accepted = await getDb(database)
          .select({
            observationId: acceptedOrders.id,
            emailId: acceptedOrders.emailId,
            purchaseId: acceptedOrders.purchaseId,
          })
          .from(acceptedOrders)
          .where(
            inArray(
              acceptedOrders.id,
              observations.map((row) => row.id),
            ),
          );
        await reconcileEmailOrderInputs(database, {
          purchaseIds: [
            ...new Set(
              accepted.flatMap((row) =>
                row.purchaseId ? [row.purchaseId] : [],
              ),
            ),
          ],
        });
        const emailIds = observations.flatMap((row) =>
          row.emailId ? [row.emailId] : [],
        );
        if (emailIds.length) {
          const links = emailLinkDecisionsReadForEmails(
            uuidArrayParam(emailIds),
          );
          const dismissed = await getDb(database)
            .select({
              emailId: links.emailId,
              purchaseId: links.purchaseId,
            })
            .from(links)
            .where(
              and(
                inArray(links.emailId, emailIds),
                eq(links.decision, "dismissed"),
                eq(links.active, true),
              ),
            );
          const deniedTargets = dismissed.length
            ? await getDb(database)
                .select({
                  id: purchase.id,
                  vendorId: purchase.vendorId,
                  orderId: purchase.orderId,
                })
                .from(purchase)
                .where(
                  and(
                    inArray(
                      purchase.id,
                      dismissed.map((row) => row.purchaseId),
                    ),
                    notDeleted(purchase),
                  ),
                )
            : [];
          const deniedKnownOrder = observations.some((row) =>
            dismissed.some((choice) => {
              const target = deniedTargets.find(
                (target) => target.id === choice.purchaseId,
              );
              const orderId = row.extraction.candidate?.orderId;
              return (
                choice.emailId === row.emailId &&
                target?.vendorId === row.vendorId &&
                !!target.orderId &&
                !!orderId &&
                normalizeOrderKey(target.orderId) === normalizeOrderKey(orderId)
              );
            }),
          );
          if (
            deniedKnownOrder ||
            accepted.some((row) =>
              dismissed.some(
                (choice) =>
                  choice.emailId === row.emailId &&
                  choice.purchaseId === row.purchaseId,
              ),
            )
          )
            throw new Error(
              "A member dismissed this Email for that Purchase; review the Email before importing it.",
            );
        }
        const records = await getDb(database)
          .select()
          .from(recordKey)
          .where(
            and(
              eq(recordKey.scopeKind, "purchaseEvent"),
              eq(recordKey.entity, "purchase"),
              isNull(recordKey.rejectedAt),
              isNull(recordKey.mergedAt),
            ),
          );
        const purchases = await getDb(database)
          .select({
            id: purchase.id,
            shortcode: purchase.shortcode,
            createdThisCommit: sql<boolean>`${purchase.createdAt} >= transaction_timestamp()`,
          })
          .from(purchase)
          .where(notDeleted(purchase));
        const bindings = await getDb(database)
          .select()
          .from(evidenceBinding)
          .where(
            and(
              eq(evidenceBinding.factKind, "orderObservation"),
              inArray(
                evidenceBinding.factId,
                observations.map((row) => row.id),
              ),
            ),
          );
        const bookedPurchases = new Set(
          auditIds.length &&
            outcomes.some((row) =>
              row.gaps.some(
                (gap) => gap.kind === "decision" || gap.kind === "unsupported",
              ),
            )
            ? (
                await getDb(database)
                  .selectDistinct({ id: expense.purchaseId })
                  .from(auditLog)
                  .innerJoin(
                    expense,
                    and(eq(auditLog.entityId, expense.id), notDeleted(expense)),
                  )
                  .where(
                    and(
                      inArray(auditLog.id, auditIds),
                      eq(auditLog.entityKind, "expense"),
                      eq(auditLog.action, "create"),
                    ),
                  )
              ).map(({ id }) => id)
            : [],
        );
        const sourceReviews = new Set<string>();
        const gapReviews = new Map<string, string[]>();
        const items = preparation.acceptedOrders.map((prepared) => {
          const observation = observations.find(
            (row) => row.id === prepared.observationId,
          )!;
          const key =
            bindings.find((row) => row.factId === observation.id)?.eventKey ??
            orderEventKey(observation);
          const owned = records.find((row) => row.scopeKey === key);
          const saved = purchases.find((row) => row.id === owned?.entityId);
          const relatedScopes = new Set([
            key,
            orderEventKey(observation),
            ...orderPaymentKeys(observation),
          ]);
          const relatedOutcomes = outcomes.filter((row) =>
            relatedScopes.has(row.scope.key),
          );
          const gaps = [
            ...new Map(
              relatedOutcomes
                .flatMap((row) => row.gaps)
                .map((gap) => [`${gap.kind}:${gap.input}`, gap] as const),
            ).values(),
          ];
          // A disagreement whose question an agent owns (equal totals, only
          // the line mapping open) still needs the source-order review; its
          // Drift's own approval gap is not that question.
          const disagrees = relatedOutcomes.some(
            (row) => !!row.disagreements?.length,
          );
          const decisionGaps = gaps.filter(
            (gap) =>
              (gap.kind === "decision" || gap.kind === "unsupported") &&
              !(disagrees && isDriftGap(gap)),
          );
          const needsDecision =
            decisionGaps.length > 0 ||
            disagrees ||
            relatedOutcomes.some(
              (row) => row.status === "failed" || row.status === "conflict",
            );
          // Choosing among bank charges can wait after the order books its
          // Expenses. Ownership disputes still block source acceptance.
          const bookedWithReview =
            saved &&
            needsDecision &&
            bookedPurchases.has(saved.id) &&
            accepted.some(
              (row) =>
                row.observationId === observation.id &&
                row.purchaseId === saved.id,
            ) &&
            !disagrees &&
            relatedOutcomes.every(
              (row) =>
                row.status !== "failed" &&
                row.status !== "conflict" &&
                row.gaps.every(
                  (gap) =>
                    (gap.kind !== "decision" && gap.kind !== "unsupported") ||
                    (row.scope.key.startsWith("payment:") &&
                      row.scope.key !== key &&
                      row.scope.key !== orderEventKey(observation) &&
                      gap.kind === "decision" &&
                      gap.input.startsWith(
                        PAYMENT_REVIEW_QUESTIONS.chargeChoice,
                      )),
                ),
            );
          const acceptedReplay =
            !!saved &&
            retainedFacts.has(observation.id) &&
            acceptedReplayObservations.has(observation.id) &&
            !changedSubjects.has(
              `purchaseEvent:${orderEventKey(observation)}`,
            ) &&
            !changedSubjects.has(orderEventKey(observation)) &&
            !outcomes.some(
              (row) =>
                row.scope.key === key &&
                (row.status === "failed" || row.status === "conflict"),
            );
          if (
            !acceptedReplay &&
            !bookedWithReview &&
            (decisionGaps.some(
              (gap) => gap.kind === "decision" && !gap.actions.length,
            ) ||
              (disagrees && !decisionGaps.length))
          )
            sourceReviews.add(observation.id);
          if (
            scope.purpose !== "mail_import" &&
            !acceptedReplay &&
            needsDecision
          )
            gapReviews.set(observation.id, [
              ...new Set([
                ...decisionGaps.map((gap) => gap.input),
                ...relatedOutcomes.flatMap((row) => row.disagreements ?? []),
                ...relatedOutcomes.flatMap((row) =>
                  row.status === "failed" || row.status === "conflict"
                    ? [
                        scrubErrorMessage(
                          row.error ?? "The order could not be reconciled.",
                        ),
                      ]
                    : [],
                ),
              ]),
            ]);
          return {
            stableOrderId: prepared.stableOrderId,
            outcome: acceptedReplay
              ? "replayed"
              : saved && (!needsDecision || bookedWithReview)
                ? saved.createdThisCommit
                  ? "created"
                  : retainedFacts.has(observation.id) &&
                      !changedSubjects.has(
                        `purchaseEvent:${orderEventKey(observation)}`,
                      ) &&
                      !changedSubjects.has(orderEventKey(observation))
                    ? "replayed"
                    : "updated"
                : "conflict",
            purchaseId: saved?.shortcode ?? null,
            findingCount: 0,
          };
        });
        async function publishAcceptedSources() {
          for (const prepared of preparation.acceptedOrders) {
            const item = items.find(
              (item) => item.stableOrderId === prepared.stableOrderId,
            );
            const saved = purchases.find(
              (row) => row.shortcode === item?.purchaseId,
            );
            const observation = observations.find(
              (row) => row.id === prepared.observationId,
            );
            const order = stored.find(
              ({ order }) => order.stableOrderId === prepared.stableOrderId,
            )?.order;
            if (item && observation) {
              if (
                item.outcome === "conflict" &&
                saved &&
                sourceReviews.has(observation.id) &&
                observation.extraction.candidate?.currency === "USD"
              ) {
                const review = await (
                  await import("~/server/domains/purchase-import/repo/reconciliation-publication")
                ).publishSourceOrderReconciliation(
                  database,
                  {
                    observationId: observation.id,
                    purchaseId: saved.id,
                    runId: scope.runId,
                  },
                  actor,
                );
                item.findingCount += Number(review.created);
              } else {
                for (const summary of gapReviews.get(observation.id) ?? []) {
                  const review = await publishRunFinding(database, {
                    runId: scope.runId,
                    ledgerPartyId: scope.ledgerPartyId,
                    entityKind: saved
                      ? "purchase"
                      : observation.emailId
                        ? "email"
                        : "run",
                    entityId: saved?.id ?? observation.emailId ?? scope.runId,
                    kind: "other",
                    summary: summary.slice(0, 1_000),
                    proposedFix: null,
                    evidenceFingerprint: await sha256Hex(
                      JSON.stringify({
                        observationId: observation.id,
                        summary,
                      }),
                    ),
                  });
                  item.findingCount += Number(review.created);
                }
              }
            }
            if (
              item &&
              item.outcome !== "conflict" &&
              item.outcome !== "replayed" &&
              saved
            ) {
              const products = [
                ...(preparedCatalogProducts
                  .get(prepared.stableOrderId)
                  ?.values() ?? []),
              ];
              if (products.length) {
                const lines = await getDb(database)
                  .select({ productId: expense.productId })
                  .from(expense)
                  .where(
                    and(
                      eq(expense.purchaseId, saved.id),
                      inArray(expense.productId, products),
                      notDeleted(expense),
                    ),
                  );
                const identityOnly = products.filter(
                  (id) => !lines.some((line) => line.productId === id),
                );
                if (identityOnly.length)
                  await (
                    await import("~/server/domains/purchase/repo/purchase-products")
                  ).attachPurchaseProducts(
                    database,
                    saved.id,
                    identityOnly,
                    actorInRun(actor, scope.runId),
                  );
              }
            }
            if (item && item.outcome !== "conflict" && saved && observation)
              await (
                await import("~/server/domains/purchase-import/repo/shipment-intake")
              ).recordImportedShipmentEvidence(
                database,
                {
                  source: {
                    kind: importSourceKind.parse(observation.sourceKind),
                    externalKey: observation.sourceExternalKey,
                    checksum: observation.checksum,
                  },
                  runId: scope.runId,
                  ledgerPartyId: scope.ledgerPartyId,
                  purchaseId: saved.id,
                  shipments: observation.extraction.candidate?.shipments ?? [],
                },
                actorInRun(actor, scope.runId),
              );
            if (
              !item ||
              item.outcome === "conflict" ||
              item.outcome === "replayed" ||
              !saved ||
              !observation ||
              !order
            )
              continue;
            const vendorId = order.vendorId ?? scope.vendorId;
            if (!vendorId)
              throw new Error("The accepted source Vendor is missing");
            await recordRetainedImportAcceptance(getDb(database), {
              ledgerPartyId: scope.ledgerPartyId,
              kind: importSourceKind.parse(order.sourceKind),
              externalKey: order.sourceExternalKey,
              checksum: observation.checksum,
              orderKey: observation.orderKey,
              vendorId,
              purchaseId: saved.id,
              observationId: observation.id,
              runId: scope.runId,
            });
          }
        }
        await publishAcceptedSources();
        const importedMail = new Map<
          string,
          Parameters<typeof linkImportedMail>[1]
        >();
        const thumbnailWork: Parameters<typeof attachOrderLineThumbnails>[1][] =
          [];
        // An Email completes, and a takeover moves it, only once every order
        // prepared from it reached a Purchase; a conflicting sibling keeps
        // the whole Email where it is.
        const reached = (order: (typeof stored)[number]["order"]) => {
          const item = items.find(
            (item) => item.stableOrderId === order.stableOrderId,
          );
          return Boolean(item?.purchaseId) && item?.outcome !== "conflict";
        };
        const incompleteMail = new Set(
          stored.flatMap(({ order }) => {
            const mail = mailSources.get(order.id);
            return mail && !reached(order) ? [mail.id] : [];
          }),
        );
        for (const { order } of stored) {
          const mail = mailSources.get(order.id);
          const item = items.find(
            (item) => item.stableOrderId === order.stableOrderId,
          );
          if (!mail || !item?.purchaseId || item.outcome === "conflict")
            continue;
          const saved = purchases.find(
            (row) => row.shortcode === item.purchaseId,
          );
          if (!saved) throw new Error("Imported Purchase is missing");
          const standing = standingPurchasers.get(order.id);
          if (standing && item.outcome !== "replayed") {
            const [applied] = await getDb(database)
              .select({ accountId: purchase.vendorAccountId })
              .from(purchase)
              .where(and(eq(purchase.id, saved.id), notDeleted(purchase)));
            if (applied?.accountId !== standing)
              throw new Error(
                "The Purchase did not retain its proven Vendor Account",
              );
            await withKernelApply(
              {
                scope: { kind: "purchaseEvent", key: saved.id },
                version: 0,
                rule: "standing-vendor-purchaser",
                inputs: [
                  {
                    kind: "email",
                    id: mail.emailId,
                    checksum: mail.rawChecksum,
                  },
                ],
              },
              () =>
                logAuditEntries(database, systemActor(), [
                  {
                    entityKind: "purchase",
                    entityId: saved.id,
                    action: "update",
                    changes: { vendorAccountId: { from: null, to: standing } },
                  },
                ]),
            );
          }
          const extraction = importExtractionOutcome.parse(order.extraction);
          const target = {
            event: extraction.candidate?.sourceEvent ?? "confirmation",
            purchaseId: saved.id,
            purchaserPartyId: purchaserParties.get(order.id) ?? null,
          };
          // Thumbnails still attach to the Purchase this order reached.
          thumbnailWork.push({
            purchaseId: saved.id,
            mailContent: mail.content,
            lines: extraction.candidate?.lines ?? [],
          });
          if (incompleteMail.has(mail.id)) continue;
          const current = importedMail.get(mail.id);
          const newBooking = item.outcome !== "replayed";
          if (current) {
            current.purchases.push(target);
            current.newBooking ||= newBooking;
          } else {
            const attachmentDecisions = preparedAttachments.get(mail.id);
            if (!attachmentDecisions)
              throw new Error("Email attachment purposes were not reviewed.");
            importedMail.set(mail.id, {
              mail,
              purchases: [target],
              actorUserId: actor.userId,
              runId: scope.runId,
              newBooking,
              attachmentDecisions,
            });
          }
        }
        const released = await transferImportedMailSources(
          database,
          scope.runId,
          input._runExecution.operationId,
          [...takeovers.values()].filter((fence) =>
            importedMail.has(fence.orderMailId),
          ),
        );
        for (const emailImport of importedMail.values())
          await linkImportedMail(database, emailImport);
        // After the link: the old Run's settlement reads the completed Email.
        await withTransaction(database, async (tx) => {
          for (const runId of released) await settleMailRunInReview(tx, runId);
        });
        if (
          importedMail.size &&
          items.some(
            (item) => item.outcome === "created" || item.outcome === "updated",
          )
        )
          await (
            await import("~/server/workflows/background-tasks/publish")
          ).publishBackgroundTasks(
            database,
            [
              {
                kind: "maintenance.purchase-discovery",
                requestedAt: new Date().toISOString(),
              },
            ],
            { source: "mail-import-evidence" },
          );
        const requiresReview =
          scope.purpose !== "mail_import" &&
          items.some(
            (item) => item.outcome === "conflict" || item.findingCount > 0,
          );
        const memberImport = scope.purpose === "file_import" && !requiresReview;
        const result = commitPurchaseImportOut.parse({
          runId: scope.shortcode,
          operationId: input._runExecution.operationId,
          status: memberImport ? "completed" : "running",
          items,
        });
        await ledger.complete(getDb(database), {
          ...result,
          requiresReview,
          auditIds,
        });
        if (scope.purpose === "file_import")
          await publishPreparedImport(database, scope.runId, null);
        await getDb(database)
          .update(runTable)
          .set({
            status: memberImport ? "completed" : "running",
            endedAt: memberImport ? new Date() : null,
            failureCode: null,
            ordersSeen: sql`${runTable.ordersSeen} + ${items.length}`,
            imported: sql`${runTable.imported} + ${items.filter((item) => item.outcome === "created").length}`,
            updated: sql`${runTable.updated} + ${items.filter((item) => item.outcome === "updated").length}`,
            skipped: sql`${runTable.skipped} + ${items.filter((item) => item.outcome === "replayed").length}`,
            updatedAt: new Date(),
          })
          .where(eq(runTable.id, scope.runId));
        await (
          await import("~/server/kernel/api")
        ).emitWrites(database, {
          table: runTable,
          entity: "run",
          ids: [scope.runId],
          columns: [
            "status",
            "endedAt",
            "ordersSeen",
            "imported",
            "updated",
            "skipped",
            "updatedAt",
          ],
        });
        await recordChange(database, { kind: "source", categories: ["run"] });
        return {
          result,
          requiresReview,
          thumbnailWork,
          createdProductIds: [...createdProductIds],
        };
      });
    },
  );
  for (const work of transactionResult.thumbnailWork)
    await attachOrderLineThumbnails(db, work);
  const result = transactionResult.requiresReview
    ? await finalizeReviewRun(db, scope.runId, input._runExecution.operationId)
    : transactionResult.result;
  if (transactionResult.createdProductIds.length && hooks?.onProductsCreated)
    await hooks
      .onProductsCreated(transactionResult.createdProductIds, scope.runId)
      .catch((error) =>
        log.warn("Post-commit Product follow-up failed", {
          runId: scope.runId,
          error: scrubErrorMessage(String(error)),
        }),
      );
  return result;
}
/** A stored result without the server's own observations. */
function publicOperationResult(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result))
    return result;
  return Object.fromEntries(
    Object.entries(result).filter(
      ([key]) => !PRIVATE_PREPARATION_KEYS.has(key),
    ),
  );
}

export async function purchaseImportOperationStatus(
  db: Database,
  rawInput: z.input<typeof importOperationStatusInput>,
  actor: ActorContext,
) {
  const input = importOperationStatusInput.parse(rawInput);
  const execution = input._runExecution;
  // A member's operation without a named Run reads back from the Run its own
  // operation id keyed: a preparation's or a mail resolve's receipt Run.
  const [keyed] =
    execution.runId || execution.run
      ? []
      : await getDb(db)
          .select({ id: runTable.id })
          .from(runTable)
          .where(
            inArray(runTable.clientKey, [
              `purchase-import:${actor.userId}:${execution.operationId}`,
              `mail-resolve:${actor.userId}:${execution.operationId}`,
            ]),
          )
          .limit(1);
  const scope = keyed
    ? await loadImportScope(db, keyed.id, actor)
    : await importRunScope(db, actor, execution);
  const operation = await readOperation(getDb(db), {
    runId: scope.runId,
    operationId: input._runExecution.operationId,
  });
  if (!operation) throw new Error("Purchase import operation was not found");
  return importOperationStatusOut.parse({
    runId: scope.shortcode,
    operationId: input._runExecution.operationId,
    kind: operation.kind,
    state: operation.state,
    result: publicOperationResult(operation.result),
    error: operation.error,
    startedAt: operation.startedAt.toISOString(),
    completedAt: operation.completedAt?.toISOString() ?? null,
  });
}
