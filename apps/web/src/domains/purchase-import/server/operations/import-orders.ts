import {
  actorInRun,
  systemActor,
  type ActorContext,
} from "@cubby/schemas/context";
import type { EvidenceRoute } from "@cubby/schemas/data-sources";
import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import {
  type LedgerPartyId,
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
  type PurchaseId,
  type RunId,
  type VendorId,
  emailId,
  runEntityId,
} from "@cubby/schemas/identifiers";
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
  runPurpose,
  importOperationStatusInput,
  importOperationStatusOut,
  type CommitPurchaseImportInput,
  type ExtractedPurchaseLine,
  type ImportWriterInput,
  type PreparePurchaseImportInput,
  type PurchaseImportRunExecution,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, count, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsReadForEmails } from "~/domains/email/server/repo/email-decision-sql";
import {
  assertMemberDistinctForImport,
  distinctPurchases,
  reconcileEmailOrderInputs,
} from "~/domains/email/server/repo/email-purchase-decision";
import { decideExpenseLineRole } from "~/domains/expense/server/service/expense-line-role";
import { convergePhysicalCopyLinksForPurchases } from "~/domains/inventory/server/repo/acquisition-convergence";
import {
  hydrateRetainedMailRow,
  matchesPreloadedMail,
  parseMailSourceKey,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { amazonAsin } from "~/domains/product/server/repo/amazon-asin";
import {
  externalIdKey,
  findProductsByExternalIds,
  type ProductHit,
  type ExternalIdPair,
} from "~/domains/product/server/repo/find-by-external-ids";
import {
  lookupProductIdentifierSources,
  resolveVendorProductIdentifierSource,
} from "~/domains/product/server/repo/product-identifier-source";
import {
  CONVERGENCE_AUTO_MATCH_REASON,
  CONVERGENCE_REVIEW_MATCH_REASON,
  evaluateProductIdentityConvergence,
  type ProductConvergenceEvaluation,
  type ProductIdentityInput,
} from "~/domains/product/server/repo/product-identity-convergence";
import { productIdentityOverlap } from "~/domains/product/server/repo/product-identity-overlap";
import {
  leavesVariantUnstated,
  productVariantColumns,
} from "~/domains/product/server/repo/proven-identity";
import {
  findProductIdentityReviewCandidates,
  findProductNameCandidatesByName,
  PRODUCT_IDENTITY_REVIEW_REASON,
} from "~/domains/product/server/repo/resolve-names";
import {
  isSeparatePackage,
  titleNamesBrand,
  type PackageFields,
} from "~/domains/product/server/repo/separate-package";
import {
  canBindProvenGoods,
  isAmbiguousReceiptTitle,
} from "~/domains/purchase-import/server/policy/receipt-product";
import {
  beginMailSettlement,
  mailFillsBooked,
  namedDistinct,
  releaseAnsweredUndo,
  type ReviewedMailOrder,
} from "~/domains/purchase-import/server/repo/fill-booked-charge";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import {
  type ImportScope,
  ImportSourceUnavailable,
  loadImportScope,
  resolveImportScopeVendorAccountId,
  canonicalMailSourceKey,
  retainedMailSource,
  readUnchangedMailSource,
  assertAdmittedMail,
  verifyUnchangedMailRow,
} from "~/domains/purchase-import/server/repo/import-scope";
import {
  fenceStandaloneMailSources,
  type StandaloneMailSourceFence,
} from "~/domains/purchase-import/server/repo/mail-import-run";
import {
  MAIL_SOURCE_TRANSFER_OPERATION,
  mailSourceTransferReceipt,
} from "~/domains/purchase-import/server/repo/mail-run-membership";
import { settleMailRunInReview } from "~/domains/purchase-import/server/repo/mail-run-settlement";
import { proveOrderLine } from "~/domains/purchase-import/server/repo/order-line-proof";
import {
  promoteHistoricalAcceptedObservation,
  acceptedSourceExtraction,
} from "~/domains/purchase-import/server/repo/reconciliation-observations";
import { publishHeldOrderReview } from "~/domains/purchase-import/server/repo/reconciliation-publication";
import { recordImportedShipmentEvidence } from "~/domains/purchase-import/server/repo/shipment-intake";
import { resolvePreparedImportProducts } from "~/domains/purchase-import/server/repo/writer";
import { isOpenTotal } from "~/domains/purchase-money/server/policy/import-plan";
import { receiptPhotoTargetField } from "~/domains/purchase-money/server/policy/order-identity";
import {
  acceptedOrders,
  acceptedOrdersForEmailSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { prepareDeletedPurchaseReimport } from "~/domains/purchase-money/server/repo/deleted-purchase-reimport";
import {
  MODEL_STYLE_MATCH_REASON,
  modelStyleTokens,
  sharesModelWithinManufacturer,
} from "~/domains/purchase-money/server/repo/manufacturer-identity";
import { retainOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import {
  appendOrderEvidence,
  orderEventKey,
} from "~/domains/purchase-money/server/repo/order-evidence";
import {
  heldOrderKeys,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  emptyOrderTargetFingerprint,
  reviewOrderTarget,
  type OrderBatch,
} from "~/domains/purchase-money/server/repo/order-purchase-review";
import {
  commitOrderEvidence,
  readOrderSettlement,
  type OrderCommitDecision,
} from "~/domains/purchase-money/server/repo/order-purchase-settlement";
import {
  isSiblingPlatformMailSender,
  mailProofVendor,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { lockPartySettlement } from "~/domains/purchase-money/server/repo/settlement-lock";
import { recordRetainedImportAcceptance } from "~/domains/purchase-money/server/repo/source-claim-family";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import {
  lineExternalIdentity,
  lineIdentifierRequests,
} from "~/domains/purchase-money/server/repo/writer-decisions";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import { actorSnapshot, ensureRun } from "~/domains/run/server/repo/ensure-run";
import { importReviewGap } from "~/domains/run/server/repo/import-review-read";
import { executeAtomicOperation } from "~/domains/run/server/repo/operation";
import {
  assertRunCapability,
  runPurposePolicy,
} from "~/domains/run/server/repo/purpose-policy-rules";
import { preparedImportHasCommitSql } from "~/domains/run/server/repo/run-execution";
import {
  insertOperation,
  readOperation,
  setOperationResult,
} from "~/domains/run/server/repo/run-operation";
import { printsProvisionalTotal } from "~/lib/evidence-text";
import type { DecisionPort } from "~/server/ai/decision-model";
import { mailAttributionChoices } from "~/server/ai/policy/prompts/mail";
import type { Database } from "~/server/db";
import { productBrandNameSql } from "~/server/db/computed/product-brand-sql";
import {
  boundTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { acquireMoneyLock, withMoneyLock } from "~/server/db/money-lock";
import { checkPiWriteScope } from "~/server/db/pi-write-context";
import {
  expense,
  importPreparedLine,
  importPreparedOrder,
  email as emailTable,
  orderMailAttachment,
  product,
  purchase,
  run as runTable,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  auditedInRun,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";
import { createLogger } from "~/server/observability/log";
import { recordTargetedRepairHints } from "~/server/workflows/targeted-repair";

import {
  assertCreatedVendorIdentity,
  createReceiptImportVendor,
  importVendorCandidates,
  resolveImportVendor,
} from "../repo/import-vendor";
import { readMailOwnerEvidence } from "../repo/mail-owner";
import type { MailOwnerContext } from "../repo/mail-owner-types";
import {
  connectedOrderPurchaserProof,
  assertPurchaserBinding,
  assertTargetOwnedBy,
  readPurchaserProof,
  runVendorAccountFor,
} from "../repo/purchaser-evidence";
import { receiptRepairRefused } from "../repo/receipt-repair-handoff";
import {
  assertReceiptShopTarget,
  householdShopRepair,
  householdShopVendorProof,
  readSharedReceiptPurchaserProof,
  requireNewReceiptSeller,
  verifyReceiptShop,
} from "../repo/receipt-repair-seller";
import { importUndoReceipt } from "../repo/undo-import";
import { mailJudgmentEvidence } from "../service/mail-source-judgment";
import { attachOrderLineThumbnails } from "./line-thumbnails";
import {
  attachmentEvidenceFingerprint,
  prepareMailAttachmentDecisions,
  type PreparedMailAttachmentDecisions,
} from "./mail-attachment-purpose";
import {
  applyMailSourceAdmissions,
  prepareMailSourceAdmissions,
} from "./mail-source-admission";
import { linkImportedMail } from "./mail-tool";
import {
  assertDirectHouseholdReceiptSeller,
  assertNoReceiptReversal,
  assertReceiptRepairIdentity,
  assertReceiptRepairOrder,
  assertReceiptRepairPurchaser,
  assertReceiptRepairUndo,
  numberlessReceiptPurchase,
  readReceiptRepairReuse,
  receiptRepairForImport,
  recordReceiptRepair,
} from "./receipt-repair-order";

const operationArgs = (input: {
  prepareOperationId: string;
  defaultTrade?: CommitPurchaseImportInput["defaultTrade"];
  defaultProjectId?: CommitPurchaseImportInput["defaultProjectId"];
  defaultOutingId?: CommitPurchaseImportInput["defaultOutingId"];
  resolutions: CommitPurchaseImportInput["resolutions"];
}) => ({
  prepareOperationId: input.prepareOperationId,
  defaultTrade: input.defaultTrade,
  defaultProjectId: input.defaultProjectId,
  defaultOutingId: input.defaultOutingId,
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
  throw createAppError(
    "REQUIRED_FIELD_MISSING",
    "Name the import Run (`run`) that this import's preparation returned.",
  );
}

type ActiveReceiptRepair = NonNullable<
  Awaited<ReturnType<typeof receiptRepairForImport>>
>;
type ImportOrderCandidate = NonNullable<
  PreparePurchaseImportInput["orders"][number]["extraction"]["candidate"]
>;

async function reviewReceiptRepairPreparation(
  db: Database,
  {
    repair,
    vendorId,
    candidate,
    mail,
    distinctFrom,
    requested,
  }: {
    repair: ActiveReceiptRepair;
    vendorId: VendorId | null;
    candidate: ImportOrderCandidate;
    mail?: RetainedMail | null;
    distinctFrom: readonly string[];
    requested?: PreparePurchaseImportInput["orders"][number]["targetPurchaseId"];
  },
) {
  assertReceiptRepairIdentity(repair, candidate.orderId, distinctFrom);
  const pinned = repair.scope.householdReceipt?.purchase;
  if (pinned && requested && pinned !== requested)
    throw receiptRepairRefused(
      "This receipt repair covers only the selected Purchase.",
    );
  requested = pinned ?? requested;
  if ((repair.orderKey && !repair.scope.householdReceipt) || !mail)
    return { requestedPurchase: requested, shop: null };
  await assertDirectHouseholdReceiptSeller(db, repair, mail, vendorId);
  const shop = await verifyReceiptShop(db, {
    repair,
    mail,
    receipt: candidate,
  });
  const target =
    !candidate.orderId && vendorId
      ? await numberlessReceiptPurchase(
          db,
          repair,
          vendorId,
          mail,
          candidate,
          requested,
          shop?.receiptDay,
        )
      : requested;
  await assertReceiptShopTarget(
    db,
    shop,
    target ? await resolveOrThrow(db, "purchase", target) : null,
  );
  return { requestedPurchase: target, shop };
}

function assertStatementSellerBooking(
  sellerBookingId: PurchaseId | undefined,
  bookedChargeId: PurchaseId | null,
) {
  if (sellerBookingId && sellerBookingId !== bookedChargeId)
    throw receiptRepairRefused(
      "The statement connects this seller to one Purchase. Verify that booking before using its Vendor for this receipt.",
    );
}

async function verifyPreparedReceipt(
  db: Database,
  actor: ActorContext,
  {
    repair,
    mail,
    receipt,
    vendorId,
    order,
    distinctFrom,
  }: {
    repair: ActiveReceiptRepair | null;
    mail: RetainedMail | null;
    receipt: ImportOrderCandidate;
    vendorId: VendorId | null;
    order: Pick<
      typeof importPreparedOrder.$inferSelect,
      "vendorId" | "targetPurchaseId"
    >;
    distinctFrom?: readonly string[];
  },
) {
  if (!repair || !mail)
    return { shop: null, vendorId, sellerBookingId: undefined };
  await assertDirectHouseholdReceiptSeller(db, repair, mail, vendorId);
  const { targetPurchaseId } = order;
  assertReceiptRepairIdentity(repair, receipt.orderId, distinctFrom);
  await assertNoReceiptReversal(db, repair, vendorId, receipt.orderId);
  const shop = await verifyReceiptShop(db, {
    repair,
    mail,
    receipt,
  });
  await assertReceiptShopTarget(db, shop, targetPurchaseId);
  const proof = householdShopRepair(repair)
    ? await householdShopVendorProof(db, repair, mail, shop)
    : undefined;
  if (proof !== undefined && vendorId !== (proof?.vendor.id ?? null))
    throw receiptRepairRefused(
      "Use the Vendor proved by the authenticated Shop receipt.",
    );
  const sellerBookingId = proof?.bookedPurchaseId;
  if (vendorId && !receipt.orderId) {
    const code = await numberlessReceiptPurchase(
      db,
      repair,
      vendorId,
      mail,
      receipt,
      undefined,
      shop?.receiptDay,
    );
    const target = code ? await resolveOrThrow(db, "purchase", code) : null;
    if (target !== targetPurchaseId)
      throw receiptRepairRefused(
        "The matching Purchase changed. Prepare the receipt again.",
      );
  }
  if (vendorId) return { shop, vendorId, sellerBookingId };
  const seller = await requireNewReceiptSeller(db, repair, mail, receipt, shop);
  const created = await createReceiptImportVendor(db, actor, seller);
  order.vendorId = created;
  return { shop, vendorId: created, sellerBookingId };
}

function receiptBookingScope(
  repair: ActiveReceiptRepair | null,
  actorPartyId: LedgerPartyId,
) {
  return {
    bookingPartyId: repair?.purchaserPartyId ?? actorPartyId,
    keepExistingChoices: !repair?.scope.householdReceipt,
  };
}

async function receiptOrderReview(
  db: Database,
  repair: ActiveReceiptRepair | null,
  vendorId: VendorId,
  mail: RetainedMail | null,
  extraction: (typeof sourceOrderObservation.$inferSelect)["extraction"],
  shop: Awaited<ReturnType<typeof verifyReceiptShop>>,
) {
  const shopRepair = householdShopRepair(repair);
  const undatedShopReceiptDay = shopRepair
    ? (shop?.receiptDay ?? undefined)
    : undefined;
  return {
    provenReceiptVendorId: shopRepair ? vendorId : undefined,
    undatedShopReceiptDay,
    fillsBooked:
      (!repair || !!repair.scope.householdReceipt) &&
      (await mailFillsBooked(db, mail, extraction, !!undatedShopReceiptDay)),
  };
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
  mail: RetainedMail | null | undefined,
  actor: ActorContext,
  repair: Awaited<ReturnType<typeof receiptRepairForImport>>,
) {
  if (repair) {
    if (order.vendor)
      throw receiptRepairRefused(
        "Use the proven Vendor by ID, or omit it for a verified new Shop seller.",
      );
    const named = order.vendorId
      ? await resolveOrThrow(db, "vendor", order.vendorId)
      : scope.vendorId;
    const householdMail = householdShopRepair(repair) ? mail : null;
    const proven = householdMail
      ? await householdShopVendorProof(db, repair, householdMail)
      : null;
    if (named && householdMail && proven?.vendor.id !== named)
      throw receiptRepairRefused(
        "Use the Vendor proved by the authenticated Shop receipt.",
      );
    const vendorId = named ?? proven?.vendor.id ?? null;
    if (!vendorId && (!mail || order.targetPurchaseId))
      throw receiptRepairRefused(
        "Only the authenticated receipt of an unbooked order can prove a new seller.",
      );
    if (!vendorId && mail)
      await requireNewReceiptSeller(
        db,
        repair,
        mail,
        order.extraction.candidate,
      );
    return {
      vendorId,
      vendorCandidates: [],
      createdVendor: false,
      sellerBookingId: proven?.bookedPurchaseId,
    };
  }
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
  const isSiblingPlatformSender =
    !order.vendorId && seller && mail
      ? await isSiblingPlatformMailSender(db, mail.sender)
      : false;
  const mailVendorProof =
    isSiblingPlatformSender && mail
      ? await mailProofVendor(db, mail, {
          orderId: order.extraction.candidate?.orderId ?? null,
        })
      : null;
  if (isSiblingPlatformSender && !mailVendorProof) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This shared marketplace Email did not authenticate its seller; confirm the Vendor by vendorId before importing.",
    );
  }
  const vendorId = order.vendorId
    ? await resolveOrThrow(db, "vendor", order.vendorId)
    : mailVendorProof
      ? mailVendorProof.vendor.id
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
  let createdVendor = false;
  if (!order.vendorId && seller) {
    const [created] = await getDb(db)
      .select({
        now: sql<boolean>`${vendor.createdAt} >= transaction_timestamp()`,
      })
      .from(vendor)
      .where(eq(vendor.id, vendorId));
    createdVendor = created?.now === true;
  }
  return {
    vendorId,
    vendorCandidates,
    createdVendor,
    sellerBookingId: undefined,
  };
}

const mailSourceCacheKey = (
  source: { kind: string; externalKey: string; checksum: string },
  evidenceChecksum: string,
) =>
  `${source.kind}\0${source.externalKey}\0${source.checksum}\0${evidenceChecksum}`;

async function loadPreTxMailCache<
  S extends { kind: string; externalKey: string; checksum: string },
>(
  entries: ReadonlyArray<{ source: S; evidenceChecksum: string }>,
  load: (source: S, evidenceChecksum: string) => Promise<RetainedMail | null>,
  onLoaded?: (mail: RetainedMail) => void,
): Promise<Map<string, RetainedMail | null>> {
  const preTxMail = new Map<string, RetainedMail | null>();
  for (const entry of entries) {
    const key = mailSourceCacheKey(entry.source, entry.evidenceChecksum);
    if (preTxMail.has(key)) continue;
    const mail = await load(entry.source, entry.evidenceChecksum);
    preTxMail.set(key, mail);
    if (mail) onLoaded?.(mail);
  }
  return preTxMail;
}

/**
 * Re-verify a retained Email's live DB row, checksum, attachment checksum and
 * roster membership under the write transaction, reusing pre-TX R2 content when
 * the row still points at the same original. Membership is checked before any
 * R2 read, unlike {@link retainedMailSource}.
 */
async function verifyRetainedMailSource(
  db: Database,
  scope: ImportScope,
  source: Parameters<typeof verifyUnchangedMailRow>[2],
  evidenceChecksum: string,
  preloaded?: RetainedMail | null,
): Promise<RetainedMail | null> {
  const row = await verifyUnchangedMailRow(
    db,
    scope,
    source,
    evidenceChecksum,
    false,
  );
  if (!row) return null;
  await assertAdmittedMail(db, scope, row.id);
  return preloaded && matchesPreloadedMail(row, preloaded)
    ? { ...row, content: preloaded.content }
    : hydrateRetainedMailRow(row);
}

/** Each order's verified retained Email, checked before any write. */
async function retainedMailSources(
  db: Database,
  scope: ImportScope,
  orders: PreparePurchaseImportInput["orders"],
  preloaded?: ReadonlyMap<string, RetainedMail | null>,
) {
  const retained = new Map<
    PreparePurchaseImportInput["orders"][number],
    RetainedMail | null
  >();
  const verifiedByKey = new Map<string, RetainedMail | null>();
  for (const order of orders) {
    const key = mailSourceCacheKey(order.source, order.evidenceChecksum);
    if (verifiedByKey.has(key)) {
      retained.set(order, verifiedByKey.get(key) ?? null);
      continue;
    }
    const mail = preloaded
      ? await verifyRetainedMailSource(
          db,
          scope,
          order.source,
          order.evidenceChecksum,
          preloaded.get(key),
        )
      : await retainedMailSource(
          db,
          scope,
          order.source,
          order.evidenceChecksum,
        );
    verifiedByKey.set(key, mail);
    retained.set(order, mail);
  }
  return retained;
}

type CandidateIdentityRow = {
  id: ProductId;
  shortcode: string;
  name: string;
  aliases: string[];
  brandId: string | null;
  brandName: string | null;
  categoryId: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  fit: string | null;
} & Pick<ProductIdentityInput, "attributes" | "ratingProfile">;

export async function prepareProductCandidates(
  db: Database,
  vendorId: VendorId | null,
  lines: readonly ExtractedPurchaseLine[],
  bindingOnly = false,
) {
  const principal = lines.filter((line) => line.lineKind === "principal");
  if (!vendorId || principal.length === 0)
    return new Map<
      ExtractedPurchaseLine,
      ReturnType<typeof rankProductCandidates>
    >();
  const identified = principal.filter(
    (line) => line.sku || amazonAsin(line.productUrl),
  );
  const titles = [...new Set(principal.map((line) => line.title))];
  const modelGroups = titles.flatMap((title) => {
    const tokens = modelStyleTokens(title).map((token) => token.toLowerCase());
    return tokens.length ? [{ title, tokens }] : [];
  });
  const normalizedTitles = [
    ...new Set(
      titles.map((title) =>
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/gu, " ")
          .trim(),
      ),
    ),
  ].filter(Boolean);
  const database = getDb(db);
  const sourcePromise = bindingOnly
    ? lookupProductIdentifierSources(
        db,
        identified.length ? [{ vendorId }] : [],
      ).then(([issuer]) => issuer?.source ?? "")
    : identified.length
      ? resolveVendorProductIdentifierSource(db, {
          vendorId,
          urls: identified.map(({ productUrl }) => productUrl),
        })
      : Promise.resolve("");
  const sellerVendorPromise = database
    .select({ id: vendor.id, name: vendor.name, aliases: vendor.aliases })
    .from(vendor)
    .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
    .limit(1)
    .then(([row]) => row);
  const requestsAndExactHitsPromise = sourcePromise.then(async (source) => {
    const requests = new Map(
      principal.map((line) => [line, lineIdentifierRequests(source, line)]),
    );
    const exactHits = await findProductsByExternalIds(
      db,
      [...requests.values()].flat(),
    );
    return { requests, exactHits };
  });
  // Zero-LLM proof over the whole live catalog: a proven Product joins the
  // pool however far the brand pool or the ranked list would truncate it.
  const proofsPromise = Promise.all([sourcePromise, sellerVendorPromise]).then(
    async ([source, sellerVendor]) => {
      const seller = sellerVendor
        ? { ...sellerVendor, issuerSource: source || null }
        : null;
      const entries = await Promise.all(
        principal.map(
          async (line) =>
            [line, await proveOrderLine(db, line, seller)] as const,
        ),
      );
      return new Map<ExtractedPurchaseLine, OrderLineProof>(entries);
    },
  );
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
  const modelRowsPromise = modelGroups.length
    ? database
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
        .innerJoinLateral(modelMatches, sql`true`)
    : Promise.resolve([]);
  const brandTokenSql = sql<string>`trim(regexp_replace(lower(${vendor.name}), '[^a-z0-9]+', ' ', 'g'))`;
  const brandPoolPromise: Promise<CandidateIdentityRow[]> = database
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      aliases: product.aliases,
      brandId: product.brandId,
      brandName: vendor.name,
      categoryId: product.categoryId,
      model: product.model,
      size: product.size,
      color: product.color,
      fit: product.fit,
      ...productVariantColumns,
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(
      and(
        notDeleted(product),
        or(
          eq(product.brandId, vendorId),
          normalizedTitles.length
            ? and(
                sql`length(${brandTokenSql}) >= 3`,
                sql`EXISTS (SELECT 1 FROM unnest(${textArrayParam(normalizedTitles)}) AS line_title(title)
                  WHERE strpos(' ' || line_title.title || ' ', ' ' || ${brandTokenSql} || ' ') > 0)`,
              )
            : undefined,
        ),
      ),
    )
    .orderBy(asc(product.id))
    .limit(500);
  const [
    { requests, exactHits },
    names,
    reviews,
    sellerVendor,
    proofs,
    modelRows,
    brandPool,
  ] = await Promise.all([
    requestsAndExactHitsPromise,
    findProductNameCandidatesByName(db, titles),
    findProductIdentityReviewCandidates(db, principal.map(linePackage)),
    sellerVendorPromise,
    proofsPromise,
    modelRowsPromise,
    brandPoolPromise,
  ]);
  const sellerVendorName = sellerVendor?.name ?? null;
  const modelsByTitle = new Map<string, Omit<NameCandidate, "brandCode">[]>();
  for (const { title, ...row } of modelRows) {
    const matches = modelsByTitle.get(title);
    if (matches) matches.push(row);
    else modelsByTitle.set(title, [row]);
  }
  const identityById = new Map<ProductId, CandidateIdentityRow>(
    brandPool.map((row) => [row.id, row]),
  );
  const extraCandidateIds = [
    ...new Set(
      [
        ...[...exactHits.values()].flat().map((hit) => hit.id),
        ...[...names.values()].flatMap((entry) =>
          entry.candidates.map((hit) => hit.id),
        ),
        ...reviews.flat().map((hit) => hit.id),
        ...[...modelsByTitle.values()].flat().map((hit) => hit.id),
        ...[...proofs.values()].flatMap(({ lookup }) =>
          lookup.matches.map((match) => match.productId),
        ),
      ].filter((id) => !identityById.has(id)),
    ),
  ];
  if (extraCandidateIds.length) {
    const extraRows = await database
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        aliases: product.aliases,
        brandId: product.brandId,
        brandName: vendor.name,
        categoryId: product.categoryId,
        model: product.model,
        size: product.size,
        color: product.color,
        fit: product.fit,
        ...productVariantColumns,
      })
      .from(product)
      .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
      .where(and(notDeleted(product), inArray(product.id, extraCandidateIds)));
    for (const row of extraRows) identityById.set(row.id, row);
  }
  return new Map(
    principal.map((line, index) => {
      const name = names.get(line.title);
      return [
        line,
        rankProductCandidates({
          line,
          vendorId,
          sellerVendorName,
          requests: requests.get(line) ?? [],
          exactHits,
          fuzzy: name?.candidates ?? [],
          exactNameIds: new Set(name?.exact.map(({ id }) => id)),
          review: reviews[index] ?? [],
          sharedModel: modelsByTitle.get(line.title) ?? [],
          brandPool,
          identityById,
          proof: proofs.get(line)!,
        }),
      ];
    }),
  );
}

type OrderLineProof = Awaited<ReturnType<typeof proveOrderLine>>;

/** The order line as a convergence identity, with its structured proof inputs. */
function orderLineConvergenceIdentity(
  line: ExtractedPurchaseLine,
  identity: OrderLineProof["identity"],
  vendorId: VendorId,
  sellerVendorName: string | null,
): ProductIdentityInput {
  return {
    name: line.title,
    brandId: identity.brandId,
    brandName: identity.brandName,
    sellerVendorId: vendorId,
    sellerVendorName,
    model: identity.model,
    size: identity.size,
    sizeSystem: identity.sizeSystem,
    color: identity.color,
    fit: line.fit,
    materialComposition: line.materialComposition,
    verifiedIdentifiers: {
      gtins: identity.gtins,
      asins: identity.asins,
      manufacturerParts: identity.manufacturerParts,
      issuerSkus: identity.issuerSkus,
    },
  };
}

/** The line's package as the commit guard reads it: its own fields, no guesses. */
const linePackage = ({
  title,
  size,
}: ExtractedPurchaseLine): PackageFields => ({ name: title, size });

/** A pooled catalog candidate as a convergence identity. */
function candidateConvergenceIdentity(candidate: {
  id: ProductId;
  shortcode: string;
  name: string;
  brandName: string | null;
  model: string | null;
  identity: CandidateIdentityRow | undefined;
}): ProductIdentityInput {
  const row = candidate.identity;
  return {
    id: candidate.id,
    shortcode: candidate.shortcode,
    name: row?.name ?? candidate.name,
    aliases: row?.aliases ?? [],
    brandId: row?.brandId ?? null,
    brandName: row?.brandName ?? candidate.brandName,
    categoryId: row?.categoryId ?? null,
    model: row?.model ?? candidate.model,
    size: row?.size ?? null,
    color: row?.color ?? null,
    fit: row?.fit ?? null,
    attributes: row?.attributes,
    ratingProfile: row?.ratingProfile,
  };
}

function candidateMatchReason(
  evaluation: ProductConvergenceEvaluation,
  modelRanked: boolean,
  reviewMatch: boolean,
) {
  if (evaluation.proofTier === "proven") return CONVERGENCE_AUTO_MATCH_REASON;
  if (modelRanked) return MODEL_STYLE_MATCH_REASON;
  if (evaluation.tier === "review_queue")
    return CONVERGENCE_REVIEW_MATCH_REASON;
  return reviewMatch ? PRODUCT_IDENTITY_REVIEW_REASON : undefined;
}

type NameCandidate = NonNullable<
  ReturnType<Awaited<ReturnType<typeof findProductNameCandidatesByName>>["get"]>
>["candidates"][number];

function rankProductCandidates({
  line,
  vendorId,
  sellerVendorName,
  requests,
  exactHits,
  fuzzy,
  exactNameIds,
  review,
  sharedModel,
  brandPool,
  identityById,
  proof,
}: {
  line: ExtractedPurchaseLine;
  vendorId: VendorId;
  sellerVendorName: string | null;
  requests: readonly ExternalIdPair[];
  exactHits: ReadonlyMap<string, ProductHit[]>;
  fuzzy: readonly NameCandidate[];
  exactNameIds: ReadonlySet<ProductId>;
  review: readonly NameCandidate[];
  sharedModel: readonly Omit<NameCandidate, "brandCode">[];
  brandPool: readonly CandidateIdentityRow[];
  identityById: ReadonlyMap<ProductId, CandidateIdentityRow>;
  proof: OrderLineProof;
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

  const { identity, lookup } = proof;
  // Mirrors `verifyKeyedLineProduct`: a keyed line binds its identifier's one
  // owner, else the one proven Product. Without a SKU or ASIN the issuer was
  // not read, so an owner this lookup could miss leaves the line unmarked.
  const mailCommitAccepts = (id: ProductId) => {
    if (!line.sku && !line.productUrl) return true;
    const proven =
      lookup.status === "unique" && lookup.winner?.productId === id;
    const row = identityById.get(id);
    const owned =
      exact.every((hit) => hit.id === id) &&
      !(row && leavesVariantUnstated({ name: line.title }, row));
    if (line.sku || amazonAsin(line.productUrl))
      return owned && (exact.length > 0 || proven);
    return owned && proven && !line.itemNumber;
  };
  const provenById = new Map(
    lookup.matches.map((match) => [match.productId, match]),
  );
  const incomingIdentity = orderLineConvergenceIdentity(
    line,
    identity,
    vendorId,
    sellerVendorName,
  );

  type PoolCandidate = {
    id: ProductId;
    shortcode: string;
    name: string;
    brandName: string | null;
    model: string | null;
    identity: CandidateIdentityRow | undefined;
  };
  const pool = new Map<ProductId, PoolCandidate>();
  const addToPool = (item: {
    id: ProductId;
    shortcode: string;
    name: string;
    brandName: string | null;
    model: string | null;
  }) => {
    if (!pool.has(item.id)) {
      pool.set(item.id, {
        ...item,
        identity: identityById.get(item.id),
      });
    }
  };
  for (const match of lookup.matches) {
    const row = identityById.get(match.productId);
    addToPool({
      id: match.productId,
      shortcode: match.shortcode,
      name: match.name,
      brandName: row?.brandName ?? null,
      model: row?.model ?? null,
    });
  }
  for (const hit of exact) addToPool(hit);
  for (const hit of modelRanked) addToPool(hit);
  for (const hit of review) addToPool(hit);
  for (const hit of fuzzy) addToPool(hit);
  for (const hit of brandPool) addToPool(hit);

  const scored: Array<{
    candidate: PoolCandidate;
    evaluation: ProductConvergenceEvaluation;
    exactIdentifier: boolean;
    exactName: boolean;
    modelRanked: boolean;
    reviewMatch: boolean;
  }> = [];

  for (const candidate of pool.values()) {
    const exactIdentifier = exactProductIds.has(candidate.id);
    const exactName = exactNameIds.has(candidate.id);
    const isReview = reviewIds.has(candidate.id);
    const candidateIdentity = candidate.identity;
    const proven = provenById.get(candidate.id);
    const evaluation = evaluateProductIdentityConvergence(
      incomingIdentity,
      candidateConvergenceIdentity(candidate),
      {
        // A shared identifier token only ranks; proof comes from `proven`.
        exactIdentifierMatch: exactIdentifier,
        exactNameMatch: exactName,
        provenBasis: proven?.basis ?? null,
        provenIdentifier: proven?.matchedIdentifier ?? null,
      },
    );
    // The commit guard lets the line create beside a clearly different package
    // of a Brand its title names, so nothing weaker holds it for review here.
    if (
      !proven &&
      !exactIdentifier &&
      !exactName &&
      evaluation.proofTier !== "proven" &&
      titleNamesBrand(line.title, candidate.brandName) &&
      isSeparatePackage(linePackage(line), {
        name: candidate.name,
        aliases: candidateIdentity?.aliases,
        size: candidateIdentity?.size,
      })
    )
      continue;
    const isModelRanked = modelRankedIds.has(candidate.id);
    const legacyOverlap =
      !exactIdentifier &&
      !exactName &&
      !isModelRanked &&
      !isReview &&
      evaluation.tier === "none" &&
      fuzzy.some((hit) => hit.id === candidate.id) &&
      productIdentityOverlap(
        {
          name: line.title,
          brandName:
            candidate.brandName &&
            line.title.toLowerCase().includes(candidate.brandName.toLowerCase())
              ? candidate.brandName
              : null,
          brandId: candidateIdentity?.brandId === vendorId ? vendorId : null,
        },
        {
          name: candidate.name,
          brandName: candidate.brandName,
          brandId: candidateIdentity?.brandId ?? null,
          model: candidate.model,
          aliases: candidateIdentity?.aliases,
        },
      ).relevant;
    const include =
      Boolean(proven) ||
      exactIdentifier ||
      exactName ||
      isModelRanked ||
      isReview ||
      evaluation.tier === "auto_merge" ||
      evaluation.tier === "review_queue" ||
      legacyOverlap;
    if (!include) continue;
    scored.push({
      candidate,
      evaluation,
      exactIdentifier,
      exactName,
      modelRanked: isModelRanked,
      reviewMatch: isReview,
    });
  }

  const tierPriority = (entry: (typeof scored)[number]) => {
    if (entry.evaluation.proofTier === "proven") return 6;
    if (entry.exactIdentifier) return 5;
    if (entry.evaluation.tier === "auto_merge") return 4;
    if (entry.exactName) return 3;
    if (entry.modelRanked) return 2;
    if (entry.evaluation.tier === "review_queue" || entry.reviewMatch) return 1;
    return 0;
  };

  return (
    scored
      .sort(
        (a, b) =>
          tierPriority(b) - tierPriority(a) ||
          b.evaluation.score - a.evaluation.score ||
          a.candidate.shortcode.localeCompare(b.candidate.shortcode),
      )
      // Proven candidates sort first and are never truncated.
      .slice(
        0,
        Math.max(
          20,
          scored.filter(({ evaluation }) => evaluation.proofTier === "proven")
            .length,
        ),
      )
      .map(
        ({
          candidate,
          evaluation,
          exactIdentifier,
          exactName,
          modelRanked: isModelRanked,
          reviewMatch,
        }) => ({
          productId: candidate.shortcode,
          name: candidate.name,
          brandName: candidate.brandName,
          model: candidate.model,
          exactIdentifierMatch: exactIdentifier,
          exactNameMatch: exactName,
          matchReason: candidateMatchReason(
            evaluation,
            isModelRanked,
            reviewMatch,
          ),
          convergenceTier:
            evaluation.tier !== "none" ? evaluation.tier : undefined,
          proofTier: evaluation.proofTier,
          provenBasis: evaluation.provenBasis,
          mailCommitAccepts: mailCommitAccepts(candidate.id),
        }),
      )
  );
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

type AutoProductCandidate = {
  productId: string;
  proofTier?: "proven" | "inferred" | "candidate" | "none" | null | undefined;
  convergenceTier?:
    | "auto_merge"
    | "review_queue"
    | "distinct_variant"
    | "none"
    | null
    | undefined;
  exactIdentifierMatch?: boolean | null | undefined;
  exactNameMatch?: boolean | null | undefined;
  matchReason?: string | null | undefined;
};

/**
 * Partition ranked product candidates into proven matches vs review-blocking
 * rivals so `automaticProductChoice` and `bookConnectedOrder` share one policy.
 */
export function classifyAutoProductCandidates<T extends AutoProductCandidate>(
  candidates: readonly T[],
  options?: { treatUntieredAsRival?: boolean },
): {
  proven: T[];
  uniqueProven: T | null;
  hasRival: boolean;
} {
  const treatUntieredAsRival = options?.treatUntieredAsRival ?? true;
  const proven = candidates.filter(
    (candidate) =>
      candidate.proofTier === "proven" &&
      candidate.convergenceTier !== "distinct_variant",
  );
  const hasRival = candidates.some(
    (candidate) =>
      !proven.includes(candidate) &&
      (candidate.convergenceTier === "review_queue" ||
        candidate.proofTier === "inferred" ||
        Boolean(candidate.exactIdentifierMatch) ||
        Boolean(candidate.exactNameMatch) ||
        Boolean(candidate.matchReason) ||
        (treatUntieredAsRival && candidate.convergenceTier === undefined)),
  );
  return {
    proven,
    uniqueProven: proven.length === 1 ? proven[0]! : null,
    hasRival,
  };
}

/**
 * The resolution Cubby may take without a member. Only a unique `proven`
 * candidate binds (weaker inferred/candidate rivals do not block it). A
 * keyed line mints `new` only when nothing proven or reviewable exists; a
 * SKU-less line never mints, so an unproven line waits for review.
 */
export function automaticProductChoice(
  line: ExtractedPurchaseLine,
  candidates: ReturnType<typeof rankProductCandidates>,
  lines: readonly ExtractedPurchaseLine[],
  allowNew = true,
): PreparedLineChoice["resolution"] | null {
  const { proven, uniqueProven, hasRival } =
    classifyAutoProductCandidates(candidates);
  const provenChoice = uniqueProven
    ? {
        kind: "existing" as const,
        productId: parseShortcodeFor("product", uniqueProven.productId),
      }
    : null;
  const identity = stableMerchandiseIdentity(line);
  if (!identity) return canBindProvenGoods(line) ? provenChoice : null;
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
  if (provenChoice) return provenChoice;
  if (!allowNew || proven.length > 1 || isAmbiguousReceiptTitle(line.title))
    return null;
  return hasRival ? null : { kind: "new" };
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

function matchOrderCapture(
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
  let canonicalExtraction: string | undefined;
  return (row: Awaited<ReturnType<typeof priorOrderCaptures>>[number]) =>
    row.orderKey === candidate.orderKey &&
    row.vendorId === candidate.vendorId &&
    row.sourceKind === candidate.sourceKind &&
    row.sourceExternalKey === candidate.sourceExternalKey &&
    row.checksum === candidate.checksum &&
    row.primaryDocumentImageId === candidate.primaryDocumentImageId &&
    row.screenshotImageId === candidate.screenshotImageId &&
    canonicalJson(jsonSnapshot.parse(row.extraction)) ===
      (canonicalExtraction ??= canonicalJson(
        jsonSnapshot.parse(candidate.extraction),
      ));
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

async function loadPreparationOrEmpty(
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
  if (orders.length === 0) return [];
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
  const linesByOrder = new Map<string, StoredPreparation["lines"]>();
  for (const line of lines) {
    const group = linesByOrder.get(line.preparedOrderId);
    if (group) group.push(line);
    else linesByOrder.set(line.preparedOrderId, [line]);
  }
  return orders.map((order) => ({
    order,
    lines: linesByOrder.get(order.id) ?? [],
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

/** Lock receipt Runs in cancellation order, inside the money transaction. */
async function lockImportRunRow(
  db: Database,
  { runId, receiptRepairParentId }: ImportScope,
) {
  const q = getDb(db);
  if (receiptRepairParentId)
    await q
      .select({ id: runTable.id })
      .from(runTable)
      .where(eq(runTable.id, receiptRepairParentId))
      .for("no key update");
  const [row] = await q
    .select({
      purpose: runTable.purpose,
      status: runTable.status,
      ledgerPartyId: runTable.ledgerPartyId,
      actorUserId: runTable.actorUserId,
      vendorId: runTable.vendorId,
      vendorAccountId: runTable.vendorAccountId,
      parentRunId: runTable.parentRunId,
      deletedAt: runTable.deletedAt,
    })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .for("no key update");
  return row ?? null;
}

/** Called under the Run lock, after completed-operation replay and before any business writes. */
async function assertLockedImportScope(
  db: Database,
  row: Awaited<ReturnType<typeof lockImportRunRow>>,
  actor: ActorContext,
  expected: ImportScope,
) {
  if (!row || row.deletedAt || !row.ledgerPartyId)
    throw new ImportSourceUnavailable("Import run ownership is unavailable");
  if (row.actorUserId !== actor.userId)
    throw new ImportSourceUnavailable(
      "Purchase import run is not owned by this member",
    );
  const livePurpose = runPurpose.parse(row.purpose);
  if (row.status !== "running")
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      `Purchase import run is fenced in ${row.status}`,
    );
  const liveVendorAccountId = await resolveImportScopeVendorAccountId(
    db,
    {
      purpose: livePurpose,
      ledgerPartyId: row.ledgerPartyId,
      vendorId: row.vendorId,
      vendorAccountId: row.vendorAccountId,
      parentRunId: row.parentRunId,
    },
    true,
  );
  if (
    row.ledgerPartyId !== expected.ledgerPartyId ||
    liveVendorAccountId !== expected.vendorAccountId ||
    row.vendorId !== expected.vendorId ||
    livePurpose !== expected.purpose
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
  memberSelectedTarget: z.boolean().default(false),
  /** Its target is a member's choice, whoever commits. */
  memberChooses: z.boolean().default(false),
});
const ORDER_OBSERVATIONS = "orderObservations";
const PRIVATE_RESULT_KEYS = new Set<string>([
  SOURCE_OWNER_OBSERVATIONS,
  ORDER_OBSERVATIONS,
  "repairUndo",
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
  mails: Iterable<RetainedMail | null | undefined>,
) {
  if (runPurposePolicy(scope.purpose).mailSources !== "owner") return [];
  return fenceStandaloneMailSources(db, {
    importRunId: scope.runId,
    ledgerPartyId: scope.ledgerPartyId,
    actorUserId: actor.userId,
    mails: [...mails].flatMap((mail) => (mail ? [mail] : [])),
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
  if (boundTransaction(db))
    throw new Error(
      "Purchase import preparation must start outside the database write transaction",
    );
  const parsed = preparePurchaseImportInput.parse(rawInput);
  if (parsed.orders.some((order) => order.source.kind === "shop_order"))
    throw new Error("Shop evidence must come from a connected account sync.");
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
  return withMoneyLock(db, async (transactionDb) => {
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

/** The sync holds the money gate and has already stored the authenticated source.
 * All line roles are deterministic and this entry point does no provider I/O. */
export async function bookConnectedOrder(
  db: Database,
  actor: ActorContext,
  runId: RunId,
  order: PreparePurchaseImportInput["orders"][number],
) {
  const scope = await loadImportScope(db, runId, actor);
  if (
    scope.purpose !== "shop_sync" ||
    order.source.kind !== "shop_order" ||
    !order.extraction.candidate ||
    order.extraction.candidate.lines.some(
      (line) => line.lineKind === "unclassified",
    )
  )
    throw new Error("Expected an itemized Shop sync order");
  const prepareOperationId = "prepare:" + order.itemOperationId;
  const prepared = await prepareInRun(
    db,
    preparePurchaseImportInput.parse({
      _runExecution: { runId, operationId: prepareOperationId },
      orders: [order],
    }),
    scope,
    actor,
    undefined,
    new Map(),
  );
  const lines = prepared.orders[0]!.lines;
  const resolutions = lines.flatMap((line, index) => {
    if (order.extraction.candidate?.lines[index]?.lineKind !== "principal")
      return [];
    // Only a unique proven match binds; a bare shared identifier or a fuzzy
    // match is review evidence, and a keyed line mints only with no rival.
    const { proven, uniqueProven, hasRival } = classifyAutoProductCandidates(
      line.candidates,
      { treatUntieredAsRival: false },
    );
    const resolution = uniqueProven
      ? { kind: "existing" as const, productId: uniqueProven.productId }
      : proven.length > 1 ||
          hasRival ||
          !line.identifiers.sku ||
          isAmbiguousReceiptTitle(line.title)
        ? {
            kind: "unresolved" as const,
            reason: "Shop did not establish a unique proven catalog match.",
          }
        : { kind: "new" as const };
    return [
      {
        stableOrderId: order.stableOrderId,
        stableLineId: line.stableLineId,
        resolution,
      },
    ];
  });
  const result = await commitInRun(
    db,
    commitPurchaseImportInput.parse({
      _runExecution: { runId, operationId: "commit:" + order.itemOperationId },
      prepareOperationId,
      resolutions,
    }),
    scope,
    auditedInRun(actor, runId),
  );
  return result.items[0] ?? null;
}

/** An open total books only what the merchant's own Email states as final. */
function assertFinalOpenTotal(
  sourceKind: string,
  mail: RetainedMail | null | undefined,
) {
  const read =
    sourceKind === "mail_message" && mail
      ? readCompleteMail(mail.content)
      : null;
  if (!mail || !read || read.truncated)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "open_total needs the complete text of one retained order confirmation Email.",
    );
  if (printsProvisionalTotal(`${mail.subject ?? ""}\n${read.text}`))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "This Email marks its total as estimated or still open to change, so it cannot be booked. Keep the order waiting for its final receipt.",
    );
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
  if (
    scope.purpose === "shop_sync" &&
    parsed.orders.some((order) => order.source.kind !== "shop_order")
  )
    throw new Error("Shop sync accepts only its connected account orders.");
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
      const preTxMail =
        scope.purpose === "mail_import"
          ? await loadPreTxMailCache(input.orders, (source, evidenceChecksum) =>
              readUnchangedMailSource(db, scope, source, evidenceChecksum),
            )
          : new Map<string, RetainedMail | null>();
      const needsPreLockInference =
        scope.purpose === "mail_import" ||
        (!inferred &&
          input.orders.some((order) =>
            order.extraction.candidate?.lines.some(
              (line) => line.lineKind === "unclassified",
            ),
          ));
      if (needsPreLockInference) await checkPiWriteScope(db);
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
      return withMoneyLock(db, async (transactionDb) => {
        const database = getDb(transactionDb);
        // Lock the Run before the operation: cancellation uses the same order.
        const lockedRun = await lockImportRunRow(transactionDb, scope);
        const replayed = await ledger.replay(
          database,
          preparePurchaseImportOut,
        );
        if (replayed) return replayed;
        const currentPrior = await priorPreparation(
          transactionDb,
          scope.runId,
          input.orders,
        );
        if (currentPrior) return currentPrior;
        await checkPiWriteScope(transactionDb);
        await assertLockedImportScope(transactionDb, lockedRun, actor, scope);
        const repair = await receiptRepairForImport(
          transactionDb,
          scope,
          actor,
          input.orders.length,
        );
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
          preTxMail.size > 0 ? preTxMail : undefined,
        );
        for (const order of input.orders) {
          const mail = retainedMail.get(order);
          if (isOpenTotal(order.extraction))
            assertFinalOpenTotal(order.source.kind, mail);
          if (mail)
            await assertMemberDistinctForImport(transactionDb, {
              emailId: parseEntityId("email", mail.emailId),
              checksum: mail.rawChecksum,
              targetPurchaseId: order.targetPurchaseId
                ? await resolveOrThrow(
                    transactionDb,
                    "purchase",
                    order.targetPurchaseId,
                  )
                : undefined,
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
        /** Per Vendor, the order numbers of this preparation's mails. */
        const numbers = new Map<VendorId, string[]>();
        const memberChosen = new Set<string>();
        const distinctNamed = new Map<string, readonly string[]>();
        for (const order of input.orders) {
          const { vendorId, vendorCandidates, createdVendor, sellerBookingId } =
            await preparedOrderVendor(
              transactionDb,
              order,
              scope,
              retainedMail.get(order),
              actor,
              repair,
            );
          if (createdVendor) createdVendors.add(order.stableOrderId);
          // The citations prove the number as extracted, before a stored form
          // of it can replace it below.
          if (repair) {
            assertReceiptRepairOrder(
              repair,
              vendorId,
              order,
              retainedMail.get(order),
            );
            await assertNoReceiptReversal(
              transactionDb,
              repair,
              vendorId,
              order.extraction.candidate?.orderId,
            );
          }
          const printed = order.extraction.candidate;
          if (vendorId && printed?.orderId && retainedMail.get(order)) {
            const { orderId } = printed;
            const beside = numbers.get(vendorId) ?? [];
            const [held] = await heldOrderKeys(
              transactionDb,
              vendorId,
              [orderId],
              beside,
            );
            numbers.set(vendorId, [...beside, held!]);
            if (held !== normalizeOrderKey(orderId))
              order.extraction = {
                ...order.extraction,
                candidate: { ...printed, orderId: held! },
              };
          }
          if (vendorId) claimDistinctSourceOrder(sourceOrders, order, vendorId);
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
          const distinctFrom = await distinctPurchases(
            transactionDb,
            retainedMail.get(order),
            "prepare",
            order.distinctFromPurchases,
          );
          const { requestedPurchase, shop } = repair
            ? await reviewReceiptRepairPreparation(transactionDb, {
                repair,
                vendorId,
                candidate,
                mail: retainedMail.get(order),
                distinctFrom,
                requested: order.targetPurchaseId,
              })
            : { requestedPurchase: order.targetPurchaseId, shop: null };
          distinctNamed.set(order.stableOrderId, distinctFrom);
          const {
            targetPurchaseId,
            preparedTargetId,
            bookedChargeId,
            targetPurchaseCode,
            targetFingerprint,
            memberChooses,
          } = vendorId
            ? await reviewOrderTarget(transactionDb, {
                phase: "prepare",
                ledgerPartyId: repair?.purchaserPartyId ?? scope.ledgerPartyId,
                vendorId,
                sourceKind: order.source.kind,
                sourceExternalKey: order.source.externalKey,
                requestedPurchase,
                memberChooses: !actor.runId,
                candidate,
                mail: retainedMail.get(order) ?? null,
                distinctFrom,
                ...(await receiptOrderReview(
                  transactionDb,
                  repair,
                  vendorId,
                  retainedMail.get(order) ?? null,
                  order.extraction,
                  shop,
                )),
              })
            : {
                targetPurchaseId: null,
                preparedTargetId: null,
                bookedChargeId: null,
                targetPurchaseCode: null,
                targetFingerprint: await emptyOrderTargetFingerprint(),
                memberChooses: false,
              };
          assertStatementSellerBooking(sellerBookingId, bookedChargeId);
          if (memberChooses) memberChosen.add(order.stableOrderId);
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
              targetPurchaseId: preparedTargetId,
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
          const orderKey = vendorId
            ? sourceOrderKey({
                vendorId,
                orderId: candidate.orderId,
              })
            : null;
          const [productCandidates, previous] = await Promise.all([
            prepareProductCandidates(
              transactionDb,
              vendorId,
              preparedCandidateLines,
              Boolean(repair),
            ),
            orderKey && preparedCandidateLines.some(canBindProvenGoods)
              ? priorOrderCaptures(
                  transactionDb,
                  repair?.purchaserPartyId ?? scope.ledgerPartyId,
                  [orderKey],
                )
              : Promise.resolve([]),
          ]);
          const sameCapture =
            vendorId !== null &&
            orderKey !== null &&
            previous.some(
              matchOrderCapture({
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
            const asin = amazonAsin(line.productUrl);
            const identifiers = Object.fromEntries(
              [
                line.sku ? ["sku", line.sku] : null,
                asin ? ["asin", asin] : null,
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
                !isOpenTotal(order.extraction) &&
                line.lineKind === "principal" &&
                !(sameCapture
                  ? stableMerchandiseIdentity(line)
                  : previous.length === 0 &&
                    targetPurchaseId === null &&
                    automaticProductChoice(
                      line,
                      candidates,
                      preparedCandidateLines,
                      !repair,
                    )),
            });
          }
          if (preparedLines.length)
            await database.insert(importPreparedLine).values(preparedLines);
          outputOrders.push({
            targetPurchaseId: order.targetPurchaseId ?? targetPurchaseCode,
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
                distinctFromPurchases:
                  distinctNamed.get(order.stableOrderId) ?? [],
                memberSelectedTarget: order.targetPurchaseId != null,
                memberChooses: memberChosen.has(order.stableOrderId),
              };
            }),
          }),
        );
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
  if (sources.length === 0) return [];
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

async function settleReleasedMailRuns(
  database: Database,
  released: readonly RunId[],
) {
  if (released.length === 0) return;
  await withTransaction(database, async (tx) => {
    for (const runId of released) await settleMailRunInReview(tx, runId);
  });
}

async function finalizeReviewRun(
  db: Database,
  runId: RunId,
  operationId: string,
) {
  const key = { runId, operationId };
  return withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const [current] = await tx
      .select({ status: runTable.status })
      .from(runTable)
      .where(eq(runTable.id, runId))
      .for("no key update");
    const operation = await readOperation(tx, key, { forUpdate: true });
    const receipt = recordedCommit.parse(operation?.result);
    if (current?.status !== "running" || !receipt.requiresReview)
      return commitPurchaseImportOut.parse(receipt);

    // Count the retained reports, including audit evidence about an Expense.
    const counts = await tx
      .select({ purchaseId: purchase.shortcode, count: count() })
      .from(importReviewGap)
      .leftJoin(
        expense,
        and(
          eq(importReviewGap.entityKind, runFindingEntity.enum.expense),
          eq(importReviewGap.entityId, expense.id),
        ),
      )
      .innerJoin(
        purchase,
        or(
          eq(purchase.id, expense.purchaseId),
          and(
            eq(importReviewGap.entityKind, runFindingEntity.enum.purchase),
            eq(importReviewGap.entityId, purchase.id),
          ),
        ),
      )
      .where(eq(importReviewGap.runId, runId))
      .groupBy(purchase.shortcode);
    const reports = new Map(counts.map((row) => [row.purchaseId, row.count]));
    const scopeGaps = new Map(receipt.scopeGapCounts);
    const result = commitPurchaseImportOut.parse({
      ...receipt,
      status: "needs_review",
      items: receipt.items.map((item) => {
        const reported = item.purchaseId
          ? reports.get(item.purchaseId)
          : undefined;
        return {
          ...item,
          findingCount:
            item.outcome === "replayed"
              ? 0
              : reported === undefined
                ? item.findingCount
                : reported + (scopeGaps.get(item.stableOrderId) ?? 0),
        };
      }),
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
  scopeGapCounts: z.array(z.tuple([z.string(), z.number().int()])).optional(),
});

type CommittedImport = {
  result: z.infer<typeof commitPurchaseImportOut>;
  requiresReview: boolean;
  createdProductIds: ProductId[];
  thumbnailWork: Parameters<typeof attachOrderLineThumbnails>[1][];
};

function replayCommittedImport(
  receipt: z.infer<typeof recordedCommit>,
): CommittedImport {
  return {
    result: commitPurchaseImportOut.parse(receipt),
    requiresReview: receipt.requiresReview,
    createdProductIds: [],
    thumbnailWork: [],
  };
}

export async function commitPurchaseImport(
  db: Database,
  rawInput: CommitPurchaseImportInput,
  actor: ActorContext,
  _decisionPort?: DecisionPort,
  hooks?: {
    /** How the orders reached Cubby, only when the caller read them itself. */
    route?: EvidenceRoute;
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
  if (scope.purpose === "shop_sync")
    throw new Error("Only the connected Shop sync commits this preparation.");
  // Pi's actor names its Run already. Anyone else without a route is a member or
  // their own agent, whose commit is their change, not the Run's.
  const booker = hooks?.route ? auditedInRun(actor, scope.runId) : actor;
  return commitInRun(db, input, scope, booker, _decisionPort, hooks);
}

/** File the Vendor Account this mail proved, and return its audit receipts. */
async function auditStandingMailPurchaser(
  db: Database,
  runId: RunId,
  purchaseId: PurchaseId,
  account: string,
  mail: RetainedMail,
) {
  const [applied] = await getDb(db)
    .select({ accountId: purchase.vendorAccountId })
    .from(purchase)
    .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)));
  if (applied?.accountId !== account)
    throw new Error("The Purchase did not retain its proven Vendor Account");
  const { auditIds } = await withAuditReceipts(() =>
    withKernelApply(
      {
        scope: { kind: "purchaseEvent", key: purchaseId },
        version: 0,
        rule: "standing-vendor-purchaser",
        inputs: [
          { kind: "email", id: mail.emailId, checksum: mail.rawChecksum },
        ],
      },
      () =>
        logAuditEntries(db, actorInRun(systemActor(), runId), [
          {
            entityKind: "purchase",
            entityId: purchaseId,
            action: "update",
            changes: { vendorAccountId: { from: null, to: account } },
          },
        ]),
    ),
  );
  return auditIds;
}

async function readUncommittedPreparation(
  db: Database,
  scope: ImportScope,
  prepareOperationId: string,
) {
  const [priorCommitRows, recorded] = await Promise.all([
    scope.purpose === "file_import"
      ? getDb(db)
          .select({ id: runTable.id })
          .from(runTable)
          .where(
            and(
              eq(runTable.id, scope.runId),
              preparedImportHasCommitSql(sql`${runTable.id}`, {
                allowFailed: true,
              }),
            ),
          )
      : Promise.resolve([]),
    readOperation(getDb(db), {
      runId: scope.runId,
      operationId: prepareOperationId,
    }),
  ]);
  if (priorCommitRows[0])
    throw new Error("This prepared import has already been committed");
  if (
    recorded?.kind !== "prepare_purchase_import" ||
    recorded.state !== "completed"
  )
    throw new Error("Prepared import was not completed");
  return recorded;
}

async function commitInRun(
  db: Database,
  input: CommitPurchaseImportInput,
  scope: ImportScope,
  actor: ActorContext,
  _decisionPort?: DecisionPort,
  hooks?: Parameters<typeof commitPurchaseImport>[4],
) {
  assertRunCapability(scope.purpose, "commit_purchase_import");
  const transactionResult = await executeAtomicOperation<CommittedImport>(
    db,
    {
      runId: scope.runId,
      operationId: input._runExecution.operationId,
      kind: "commit_purchase_import",
      payload: operationArgs(input),
      subject: "Commit",
      recordFailure: true,
    },
    async (ledger) => {
      const replayed = await ledger.replay(getDb(db), recordedCommit);
      if (replayed) return replayCommittedImport(replayed);
      if (scope.status !== "running")
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          `Purchase import run is fenced in ${scope.status}`,
        );
      // Enforce Pi write-scope precedence before any mail-source, R2, AI or Gmail
      // profile read while overlapping the read-only preparation load behind it.
      const [, preTxStored] = await Promise.all([
        checkPiWriteScope(db),
        loadPreparationOrEmpty(db, scope.runId, input.prepareOperationId),
      ]);
      if (preTxStored.length === 0)
        throw new Error("Prepared import was not found");
      const preparedAttachments = new Map<
        string,
        PreparedMailAttachmentDecisions
      >();
      /** Each Email's compact HTML text, for the purchaser check. */
      const purchaserHtml = new Map<string, string | null>();
      const preTxUniqueMails = new Map<string, RetainedMail>();
      const preTxMail = await loadPreTxMailCache(
        preTxStored.map(({ order }) => ({
          source: {
            kind: importSourceKind.parse(order.sourceKind),
            externalKey: order.sourceExternalKey,
            checksum: order.sourceChecksum,
          },
          evidenceChecksum: order.evidenceChecksum,
        })),
        (source, evidenceChecksum) =>
          retainedMailSource(db, scope, source, evidenceChecksum),
        (mail) => {
          if (!preTxUniqueMails.has(mail.id)) {
            preTxUniqueMails.set(mail.id, mail);
            purchaserHtml.set(mail.id, mailJudgmentEvidence(mail).htmlText);
          }
        },
      );
      const uniqueMails = [...preTxUniqueMails.values()];
      // A sealed repair can read only its selected original. Use that
      // mailbox's owner for recipient proof while keeping the Run actor.
      const ownerPartyId =
        scope.receiptRepairParentId && uniqueMails.length === 1
          ? uniqueMails[0]!.ledgerPartyId
          : scope.ledgerPartyId;
      const purchaserMailboxes = uniqueMails
        .filter(({ ledgerPartyId }) => ledgerPartyId === ownerPartyId)
        .map(({ mailboxId }) => mailboxId);
      const ownerContextPromise: Promise<MailOwnerContext | null> =
        purchaserMailboxes.length
          ? readMailOwnerEvidence(db, {
              ledgerPartyId: ownerPartyId,
              mailboxIds: purchaserMailboxes,
              readOnly: ownerPartyId !== scope.ledgerPartyId,
            })
          : Promise.resolve(null);
      const attachmentPrepPromise = (async () => {
        if (!uniqueMails.length) return;
        const attachmentRows = await getDb(db)
          .select()
          .from(orderMailAttachment)
          .where(
            inArray(
              orderMailAttachment.orderMailId,
              uniqueMails.map((mail) => mail.id),
            ),
          );
        const rowsByMailId = new Map<
          string,
          (typeof orderMailAttachment.$inferSelect)[]
        >();
        for (const row of attachmentRows) {
          const list = rowsByMailId.get(row.orderMailId);
          if (list) list.push(row);
          else rowsByMailId.set(row.orderMailId, [row]);
        }
        for (const mail of uniqueMails) {
          const rows = rowsByMailId.get(mail.id) ?? [];
          const hasEligible = rows.some(
            (attachment) => attachment.imageId || attachment.pendingObjectKey,
          );
          if (hasEligible) {
            preparedAttachments.set(
              mail.id,
              await prepareMailAttachmentDecisions(
                db,
                mail,
                { ...actor, runId: scope.runId },
                _decisionPort,
              ),
            );
          } else {
            const decisions: PreparedMailAttachmentDecisions["decisions"] =
              new Map();
            for (const attachment of rows) {
              decisions.set(attachment.id, {
                fingerprint: attachmentEvidenceFingerprint(attachment),
                promote: false,
                upload: undefined,
              });
            }
            preparedAttachments.set(mail.id, {
              mailChecksum: mail.rawChecksum,
              decisions,
            });
          }
        }
      })();
      // Owner evidence reads Gmail profiles: before the gate, never under it.
      const [, ownerContext] = await Promise.all([
        attachmentPrepPromise,
        ownerContextPromise,
      ]);
      return withMoneyLock(db, async (database) => {
        // Serialize same-member purchase-import commits so opposite Product
        // orders cannot deadlock and concurrent prepares observe the winner.
        await lockPartySettlement(getDb(database), scope.ledgerPartyId);
        // Cancellation locks the Run before the operation row too.
        const lockedRun = await lockImportRunRow(database, scope);
        const replay = await ledger.replay(getDb(database), recordedCommit, {
          forUpdate: true,
        });
        if (replay) return replayCommittedImport(replay);
        await checkPiWriteScope(database);
        await assertLockedImportScope(database, lockedRun, actor, scope);
        const repair = await receiptRepairForImport(
          database,
          scope,
          actor,
          preTxStored.length,
        );
        const recorded = await readUncommittedPreparation(
          database,
          scope,
          input.prepareOperationId,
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
          const verifiedByKey = new Map<string, RetainedMail | null>();
          for (const { order } of stored) {
            const source = {
              kind: importSourceKind.parse(order.sourceKind),
              externalKey: order.sourceExternalKey,
              checksum: order.sourceChecksum,
            };
            const key = mailSourceCacheKey(source, order.evidenceChecksum);
            let mail: RetainedMail | null;
            if (verifiedByKey.has(key)) {
              mail = verifiedByKey.get(key) ?? null;
            } else {
              mail = await verifyRetainedMailSource(
                database,
                scope,
                source,
                order.evidenceChecksum,
                preTxMail.get(key),
              );
              verifiedByKey.set(key, mail);
            }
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
        const stored = preTxStored;
        const mailSources = new Map<string, RetainedMail | null>();
        const orderTargets = new Map<
          string,
          Awaited<ReturnType<typeof reviewOrderTarget>>["targetPurchaseId"]
        >();
        const mailOrders: ReviewedMailOrder[] = [];
        const receiptBookedCharges = new Map<string, PurchaseId>();
        const receiptTargetOrders = new Set<string>();
        const retainedProductReviews = new Set<string>();
        const acceptedReplayObservations = new Set<string>();
        const createdProductIds = new Set<ProductId>();
        const evidence: Array<
          Omit<Parameters<typeof appendOrderEvidence>[1][number], "input"> & {
            input: ImportWriterInput;
            orderVendorId: string;
          }
        > = [];
        /** Each mail order's proven purchaser, by prepared order id. */
        const purchaserParties = new Map<string, LedgerPartyId>();
        const standingPurchasers = new Map<string, string>();
        const { bookingPartyId, keepExistingChoices } = receiptBookingScope(
          repair,
          scope.ledgerPartyId,
        );
        async function loadPreparedEvidence() {
          const batchReceipts: OrderBatch[] = [];
          for (const { order, lines } of stored) {
            const source = {
              kind: importSourceKind.parse(order.sourceKind),
              externalKey: order.sourceExternalKey,
              checksum: order.sourceChecksum,
            };
            const mail = mailSources.get(order.id) ?? null;
            const reviewed = observedOrders.find(
              (row) => row.stableOrderId === order.stableOrderId,
            );
            const extraction = importExtractionOutcome.parse(order.extraction);
            if (!extraction.candidate)
              throw new Error(
                "Prepared purchase import order has no candidate",
              );
            const preparedVendorId = order.vendorId ?? scope.vendorId;
            const { vendorId, shop, sellerBookingId } =
              await verifyPreparedReceipt(database, actor, {
                repair,
                mail,
                receipt: extraction.candidate,
                vendorId: preparedVendorId,
                order,
                distinctFrom: reviewed?.distinctFromPurchases,
              });
            if (!vendorId)
              throw new Error("Prepared purchase import order has no Vendor");
            const [[liveVendor], exactReplayResult] = await Promise.all([
              getDb(database)
                .select({ id: vendor.id })
                .from(vendor)
                .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
                .limit(1),
              mail
                ? getDb(database).execute<{
                    vendorAccountId: string | null;
                  }>(sql`
                    SELECT p."vendorAccountId" FROM ${acceptedOrdersForEmailSql(
                      sql`${mail.emailId}::uuid`,
                      sql`${bookingPartyId}::uuid`,
                    )} accepted
                    JOIN ${purchase} p ON p.id = accepted."boundPurchaseId"
                    WHERE accepted.checksum = ${source.checksum}
                      AND accepted."sourceKind" = ${source.kind}
                      AND accepted."sourceExternalKey" = ${source.externalKey}
                      AND accepted."vendorId" = ${vendorId}::uuid
                    LIMIT 1`)
                : Promise.resolve({ rows: [] }),
            ]);
            if (!liveVendor)
              throw new Error(
                "The prepared order's Vendor was deleted or merged; prepare it again.",
              );
            if (reviewed?.createdVendor)
              await assertCreatedVendorIdentity(
                database,
                vendorId,
                reviewed.vendorDistinctFrom,
              );
            if (
              scope.purpose === "mail_import" &&
              scope.vendorId &&
              vendorId !== scope.vendorId
            )
              throw new Error(
                "This Mail import is limited to its selected Vendor.",
              );
            const evidenceFingerprint = await computeEvidenceFingerprint({
              source,
              evidenceChecksum: order.evidenceChecksum,
              extractionRevision: order.extractionRevision,
              extraction,
              primaryDocumentImageId: order.primaryDocumentImageId,
              screenshotImageId: order.screenshotImageId,
            });
            if (evidenceFingerprint !== order.evidenceFingerprint)
              throw new Error(
                "Prepared target or evidence changed before commit",
              );
            const { orderId: number } = extraction.candidate;
            if (
              mail &&
              number &&
              (await heldOrderKeys(database, vendorId, [number]))[0] !==
                normalizeOrderKey(number)
            )
              throw createAppError(
                "PURCHASE_IMPORT_PREPARATION_STALE",
                "Prepared target or evidence changed before commit",
              );
            const distinctFrom = await distinctPurchases(
              database,
              mail,
              "commit",
              reviewed?.distinctFromPurchases,
            );
            const {
              retained: retainedOrder,
              original: retainedOriginal,
              targetPurchaseId,
              receiptTargetId,
              bookedChargeId,
              unchosen,
              orderKey,
            } = await reviewOrderTarget(database, {
              phase: "commit",
              ledgerPartyId: bookingPartyId,
              vendorId,
              sourceKind: source.kind,
              sourceExternalKey: source.externalKey,
              candidate: extraction.candidate,
              targetPurchaseId: order.targetPurchaseId,
              memberSelectedTarget: reviewed?.memberSelectedTarget,
              memberChooses: reviewed?.memberChooses,
              targetFingerprint: order.targetFingerprint,
              mail,
              distinctFrom,
              ...(await receiptOrderReview(
                database,
                repair,
                vendorId,
                mail,
                extraction,
                shop,
              )),
              batch: batchReceipts,
              stableOrderId: order.stableOrderId,
              promoteObservation: async (tx, sourceOrderId) =>
                promoteHistoricalAcceptedObservation(tx, sourceOrderId),
            });
            assertStatementSellerBooking(sellerBookingId, bookedChargeId);
            orderTargets.set(order.id, targetPurchaseId);
            if (repair?.scope.householdReceipt && bookedChargeId)
              receiptBookedCharges.set(order.id, bookedChargeId);
            if (mail)
              mailOrders.push({
                mail,
                vendorId,
                extractionRevision: order.extractionRevision,
                at: evidence.length,
                targetPurchaseId,
                bookedChargeId,
                distinctFrom: [...distinctFrom, ...unchosen],
              });
            if (receiptTargetId) receiptTargetOrders.add(order.id);
            // The same bytes this member's accepted source already holds,
            // with its canonical Purchase live, only verify: no new binding
            // or attribution write, so no fresh purchaser proof.
            const [exactReplay] = exactReplayResult.rows;
            // A member can prove the buyer from the signed-in order page even
            // when the receipt is the first source and no Email is linked yet.
            const orderId = extraction.candidate.orderId;
            const resolvePurchaserProof = () => {
              if (
                repair &&
                mail &&
                (repair.original.ledgerPartyId !== bookingPartyId ||
                  (repair.scope.householdReceipt &&
                    repair.target.entity === "shopOrder"))
              )
                return readSharedReceiptPurchaserProof(
                  database,
                  repair,
                  shop,
                  preparedVendorId,
                );
              const session =
                reviewed?.authenticated && !actor.runId
                  ? {
                      partyId: bookingPartyId,
                      url: reviewed.authenticated.url,
                      quote: reviewed.authenticated.quote,
                    }
                  : null;
              const signedReceipt =
                session &&
                source.kind === "vendor_export" &&
                scope.purpose === "file_import";
              return (mail && !exactReplay) || signedReceipt
                ? readPurchaserProof(database, {
                    vendorId,
                    sourcePartyId: bookingPartyId,
                    mail: mail ?? null,
                    htmlText: mail
                      ? (purchaserHtml.get(mail.id) ?? null)
                      : null,
                    owner: ownerContext,
                    judgment: reviewed?.judgment ?? null,
                    session,
                    orderId,
                    allowStanding:
                      !!mail &&
                      [...mailSources.values()].filter(
                        (source) => source?.id === mail.id,
                      ).length === 1,
                    email: mail
                      ? {
                          emailId: mail.emailId,
                          checksum: mail.rawChecksum,
                        }
                      : null,
                  })
                : source.kind === "shop_order" && scope.purpose === "shop_sync"
                  ? connectedOrderPurchaserProof(database, {
                      member: bookingPartyId,
                      externalKey: source.externalKey,
                      checksum: source.checksum,
                      vendorId,
                    })
                  : null;
            };
            const proof = await resolvePurchaserProof();
            if (repair) assertReceiptRepairPurchaser(repair, proof);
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
                targetPurchaseId,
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
                : !receiptTargetId && scope.vendorAccountId
                  ? await runVendorAccountFor(database, {
                      accountId: scope.vendorAccountId,
                      vendorId,
                      ledgerPartyId: bookingPartyId,
                    })
                  : null;
            if (retainedOrder) retainedProductReviews.add(order.stableOrderId);
            const evidenceVendorId = retainedOriginal?.vendorId ?? vendorId;
            if (
              retainedOrder &&
              retainedOriginal &&
              retainedOriginal.ledgerPartyId === bookingPartyId
            ) {
              await acceptedSourceExtraction(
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
              orderKey,
              orderVendorId: liveVendor.id,
              emailId: mail?.emailId,
              route: hooks?.route,
              input: importWriterInput.parse({
                runId: scope.runId,
                ledgerPartyId: bookingPartyId,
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
          bookingPartyId,
          evidence.map((row) => row.orderKey),
        );
        const preparedProducts = new Map<string, Map<number, ProductId>>();
        const preparedCatalogProducts = new Map<
          string,
          Map<number, ProductId>
        >();
        const preparedExpenseBindings = new Map<
          string,
          Map<
            number,
            import("~/domains/purchase-money/server/policy/import-lines").ExistingExpenseSnapshot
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
            // An open total books no line. A Product here would make the
            // order look itemized before its items are read.
            const openTotal = isOpenTotal(capture.input.extraction);
            const choices = new Map(
              input.resolutions
                .filter(
                  ({ stableOrderId }) =>
                    !openTotal && stableOrderId === prepared.stableOrderId,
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
              ? previousOrders.find(
                  matchOrderCapture({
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
                !openTotal &&
                line.lineKind === "principal" &&
                !choices.has(row.stableLineId),
            );
            const reviewedKeys = new Set(
              lines
                .filter(({ row }) => choices.has(row.stableLineId))
                .map(({ line }) => lineExternalIdentity(line, "")),
            );
            const liveCandidates =
              !priorOrder && !orderTargets.get(storedOrder.order.id)
                ? await prepareProductCandidates(
                    database,
                    productVendorId,
                    omitted.flatMap(({ line }) => {
                      const key = stableMerchandiseIdentity(line);
                      // A SKU-less goods line resolves only on unique live proof.
                      if (!key) return canBindProvenGoods(line) ? [line] : [];
                      return reviewedKeys.has(key) ? [] : [line];
                    }),
                    Boolean(repair),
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
                automaticProductChoice(line, candidates, sourceLines, !repair);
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
              {
                purchaseId:
                  orderTargets.get(storedOrder.order.id) ??
                  receiptBookedCharges.get(storedOrder.order.id) ??
                  null,
                capture,
                bindingOnly: Boolean(repair),
                receiptProducts: repair
                  ? {
                      bookedFill: receiptBookedCharges.has(
                        storedOrder.order.id,
                      ),
                    }
                  : undefined,
              },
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
              // A Product this repair created is an undoable line decision,
              // not an identity named by the original mail.
              const bindings = new Map(
                [...resolved.sourceProducts].filter(
                  ([, id]) => !repair || !createdProductIds.has(id),
                ),
              );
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
        const observations = (
          await appendOrderEvidence(database, evidence)
        ).map((capture, index) => ({
          ...capture,
          orderVendorId: evidence[index]?.orderVendorId,
        }));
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
              targetPurchaseId:
                orderTargets.get(order.id) ??
                receiptBookedCharges.get(order.id) ??
                null,
              explicitReceiptTarget: receiptTargetOrders.has(order.id),
              vendorAccountId: evidence[index]?.input.vendorAccountId ?? null,
            };
          }),
        };
        if (recordedPrivate.orders.length !== preparation.acceptedOrders.length)
          throw new Error("Prepared order roster changed before commit");
        const [boundBefore, projectId, outingId] = await Promise.all([
          getDb(database)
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
            ),
          input.defaultProjectId
            ? resolveOrThrow(database, "project", input.defaultProjectId)
            : Promise.resolve(undefined),
          input.defaultOutingId
            ? resolveOrThrow(database, "outing", input.defaultOutingId)
            : Promise.resolve(undefined),
        ]);
        const reimports = await prepareDeletedPurchaseReimport(
          database,
          observations.filter(
            (row) => !boundBefore.some((bound) => bound.id === row.id),
          ),
        );
        const decisions: OrderCommitDecision[] = [...reimports.decisions];
        async function retainPreparedDecisions() {
          for (const prepared of preparation.acceptedOrders) {
            const observation = observations.find(
              (row) => row.id === prepared.observationId,
            )!;
            const event = orderEventKey(observation);
            const subject = `purchaseEvent:${event}`;
            if (
              prepared.explicitReceiptTarget &&
              boundBefore.some(
                (row) =>
                  row.id === observation.id &&
                  row.purchaseId !== null &&
                  row.purchaseId !== prepared.targetPurchaseId,
              )
            )
              throw createAppError(
                "ORDER_IDENTITY_CANDIDATE",
                "This source already belongs to a different Purchase.",
              );
            const pushAssignment = (
              assignmentSubject: string,
              field: string,
              value: (typeof decisions)[number]["value"],
            ) => {
              decisions.push({
                channel: "assignment",
                kind: "set",
                subject: assignmentSubject,
                field,
                value,
              });
            };
            if (
              prepared.targetPurchaseId &&
              (prepared.explicitReceiptTarget ||
                !boundBefore.some(
                  (row) =>
                    row.id === observation.id &&
                    row.purchaseId === prepared.targetPurchaseId,
                ))
            )
              pushAssignment(
                prepared.explicitReceiptTarget ? subject : event,
                prepared.explicitReceiptTarget
                  ? receiptPhotoTargetField(observation.id)
                  : "purchaseId",
                prepared.targetPurchaseId,
              );
            for (const [field, value] of Object.entries({
              vendorAccountId: prepared.vendorAccountId ?? undefined,
              defaultTrade: input.defaultTrade,
              defaultProjectId: projectId,
              defaultOutingId: outingId,
            }))
              if (value !== undefined) pushAssignment(subject, field, value);
            const choices = isOpenTotal(observation.extraction)
              ? []
              : input.resolutions.filter(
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
              const lineKey =
                observation.productBindings.find(
                  (row) => row.lineIndex === index,
                )?.stableLineId ?? index;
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
                  pushAssignment(
                    `expense:${recordedExpense.id}`,
                    field,
                    assigned,
                  );
                pushAssignment(
                  subject,
                  `line-record:${lineKey}`,
                  recordedExpense.id,
                );
              }
              pushAssignment(subject, `line:${lineKey}`, value);
            }
          }
        }
        const distinctFrom = await namedDistinct(
          database,
          mailOrders,
          observations,
        );
        const answered = await releaseAnsweredUndo(
          database,
          actor,
          mailOrders,
          observations,
          distinctFrom,
        );
        const { settleMailOrders, placeholderId } = await beginMailSettlement(
          database,
          mailOrders,
          answered,
          distinctFrom,
          keepExistingChoices,
        );
        const reuse = await readReceiptRepairReuse(
          database,
          repair,
          mailOrders[0]?.targetPurchaseId,
          answered[0],
        );
        await retainPreparedDecisions();
        const settlement = await commitOrderEvidence(database, actor, {
          observations: answered,
          decisions,
          acceptedReplayObservations,
          reimportProofs: reimports.proofs,
          explicitReceiptObservationIds: preparation.acceptedOrders.flatMap(
            (order) =>
              order.explicitReceiptTarget ? [order.observationId] : [],
          ),
          applyDefaultTrade: input.defaultTrade === undefined,
          distinctFrom,
          placeholderId,
        });
        const { auditIds } = settlement;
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
        const acceptedPurchaseIds = [
          ...new Set(
            accepted.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
          ),
        ];
        await reconcileEmailOrderInputs(database, {
          purchaseIds: acceptedPurchaseIds,
        });
        if (!repair)
          await convergePhysicalCopyLinksForPurchases(
            database,
            acceptedPurchaseIds,
            actor,
          );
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
        const { purchases, items, sourceReviews } = await readOrderSettlement(
          database,
          {
            observations,
            orders: preparation.acceptedOrders,
            accepted,
            settlement,
            includeAgentGaps: scope.purpose !== "mail_import",
          },
        );
        const scopeGapCounts = new Map<string, number>();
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
              const sourceReview = await publishHeldOrderReview(database, {
                sourceReviews,
                observation,
                target: saved,
                outcome: item.outcome,
                runId: scope.runId,
                actor,
              });
              if (sourceReview !== undefined) item.findingCount = sourceReview;
              else if (item.findingCount)
                scopeGapCounts.set(item.stableOrderId, item.findingCount);
            }
            if (
              item &&
              item.outcome !== "conflict" &&
              (item.outcome !== "replayed" || repair) &&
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
                if (identityOnly.length && repair)
                  throw receiptRepairRefused(
                    "The verified Product choice did not link to its booked receipt line.",
                  );
                if (identityOnly.length)
                  await attachPurchaseProducts(
                    database,
                    saved.id,
                    identityOnly,
                    actorInRun(actor, scope.runId),
                  );
              }
            }
            if (item && item.outcome !== "conflict" && saved && observation) {
              await retainOrderAliases(
                database,
                saved.id,
                observation.extraction.candidate?.orderAliases,
              );
              await recordImportedShipmentEvidence(
                database,
                {
                  source: {
                    kind: importSourceKind.parse(observation.sourceKind),
                    externalKey: observation.sourceExternalKey,
                    checksum: observation.checksum,
                  },
                  runId: scope.runId,
                  ledgerPartyId: bookingPartyId,
                  purchaseId: saved.id,
                  shipments: observation.extraction.candidate?.shipments ?? [],
                },
                actorInRun(actor, scope.runId),
              );
            }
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
              ledgerPartyId: bookingPartyId,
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
          if (standing && item.outcome !== "replayed")
            auditIds.push(
              ...(await auditStandingMailPurchaser(
                database,
                scope.runId,
                saved.id,
                standing,
                mail,
              )),
            );
          const extraction = importExtractionOutcome.parse(order.extraction);
          const target = {
            event: extraction.candidate?.sourceEvent ?? "confirmation",
            purchaseId: saved.id,
            purchaserPartyId: purchaserParties.get(order.id) ?? null,
          };
          // Thumbnails still attach to the Purchase this order reached.
          const candidateLines = extraction.candidate?.lines ?? [];
          if (repair === null && candidateLines.some((line) => line.imageUrl))
            thumbnailWork.push({
              purchaseId: saved.id,
              mailContent: mail.content,
              lines: candidateLines,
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
              learnSender: !repair,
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
        await settleReleasedMailRuns(database, released);
        const [bookedFill] = await settleMailOrders(
          actorInRun(actor, scope.runId),
          { id: scope.runId, operationId: input._runExecution.operationId },
          settlement.outcomes,
        );
        const repairUndo = await recordReceiptRepair(database, actor, repair, {
          items,
          purchases,
          observations,
          reuse,
          bookedFill,
          createdProductIds: [...createdProductIds],
          extractionRevision: mailOrders[0]?.extractionRevision,
          operationId: input._runExecution.operationId,
          runId: scope.runId,
        });
        if (
          !repair &&
          importedMail.size &&
          items.some(
            (item) => item.outcome === "created" || item.outcome === "updated",
          )
        ) {
          await recordTargetedRepairHints(database, {
            purchaseIds: purchases.map((row) => row.id),
            productIds: [...createdProductIds],
          });
        }
        const requiresReview =
          scope.purpose !== "shop_sync" &&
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
          ...(memberImport || repairUndo
            ? await importUndoReceipt(database, result, repairUndo)
            : {}),
          scopeGapCounts: [...scopeGapCounts],
        });
        await assertReceiptRepairUndo(database, repair, result);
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
        await recordChange(database, { kind: "source", categories: ["run"] });
        return {
          result,
          requiresReview,
          thumbnailWork,
          // Receipt undo checks the Products' exact saved state.
          createdProductIds: repair ? [] : [...createdProductIds],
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
          error: String(error),
        }),
      );
  return result;
}
/** A stored result without the server's own observations. */
function publicOperationResult(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result))
    return result;
  return Object.fromEntries(
    Object.entries(result).filter(([key]) => !PRIVATE_RESULT_KEYS.has(key)),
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
  const [keyed, rival] =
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
          .limit(2);
  if (rival)
    throw createAppError(
      "REQUIRED_FIELD_MISSING",
      "More than one Run uses this operation id. Specify the Run whose operation you want to read.",
    );
  const scope = keyed
    ? await loadImportScope(db, keyed.id, actor)
    : await importRunScope(db, actor, execution);
  const operation = await readOperation(getDb(db), {
    runId: scope.runId,
    operationId: input._runExecution.operationId,
  });
  if (!operation) {
    return importOperationStatusOut.parse({
      runId: scope.shortcode,
      operationId: input._runExecution.operationId,
      kind: null,
      state: "not_found",
      result: null,
      error: "Purchase import operation was not found.",
      startedAt: null,
      completedAt: null,
    });
  }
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
