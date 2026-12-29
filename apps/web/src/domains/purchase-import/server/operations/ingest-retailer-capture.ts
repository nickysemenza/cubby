import type { ActorContext } from "@cubby/schemas/context";
import type { EvidenceRoute } from "@cubby/schemas/data-sources";
import {
  parseEntityId,
  type EntityId,
  type LedgerPartyId,
  type ProductId,
  type PurchaseId,
  type RunId,
  type VendorAccountId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  holdForReview,
  importExtractionOutcome,
  isBrowserReviewHeld,
  withoutBrowserReviewHold,
  type ImportExtractionOutcome,
} from "@cubby/schemas/purchase-import";
import type {
  IngestRetailerCaptureInput,
  IngestRetailerCaptureItemOut,
  RetailerCaptureOrderInput,
} from "@cubby/schemas/retailer-capture";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, desc, eq, inArray } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  heldDecisionSubject,
  insertCaptureDecisions,
  type CaptureDecisionInput,
} from "~/domains/purchase-import/server/repo/capture-decisions";
import { requestOrderLineEnrichment } from "~/domains/purchase-import/server/repo/order-line-enrichment";
import {
  appendOrderEvidence,
  orderEventKey,
  orderPaymentKeys,
} from "~/domains/purchase-money/server/repo/order-evidence";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation, vendorAccount } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveAllOrThrow,
  resolveRowsOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

/** The capture Run's explicit Vendor account; a deleted account owns nothing. */
async function readRunAccount(
  db: Database,
  accountId: VendorAccountId | null | undefined,
) {
  if (!accountId) return null;
  const [account] = await repositoryQueries(db)
    .select({
      ledgerPartyId: vendorAccount.ledgerPartyId,
      vendorId: vendorAccount.vendorId,
    })
    .from(vendorAccount)
    .where(and(eq(vendorAccount.id, accountId), notDeleted(vendorAccount)));
  return {
    vendorAccountId: accountId,
    accountPartyId: account?.ledgerPartyId ?? null,
    accountVendorId: account?.vendorId ?? null,
  };
}

/** A durable Browser Companion hold: why, and the receipt's replay aliases. */
export type CaptureReviewHold = {
  detail: string;
  aliases?: readonly string[];
  unverified?: boolean;
};

function buildExtractionOutcome(
  order: RetailerCaptureOrderInput,
  vendorName: string,
  reviewHold?: CaptureReviewHold,
): ImportExtractionOutcome {
  // Releasing a hold must never promote a disputed claim to a ready order.
  if (reviewHold?.unverified)
    return holdForReview(
      { status: "unreadable", detail: reviewHold.detail },
      reviewHold,
    );
  const outcome = conservedExtractionOutcome(order, vendorName);
  return reviewHold ? holdForReview(outcome, reviewHold) : outcome;
}

function conservedExtractionOutcome(
  order: RetailerCaptureOrderInput,
  vendorName: string,
): ImportExtractionOutcome {
  const currency = order.currency.trim().toUpperCase();
  const hasUnpricedLine = order.lines.some((line) => line.amount === null);
  const pricedLinesMinor = hasUnpricedLine
    ? null
    : order.lines.reduce(
        (sum, line) => sum + moneyToMinor(line.amount ?? 0),
        0n,
      );
  const printedGrandTotal =
    order.printedGrandTotal !== undefined
      ? order.printedGrandTotal
      : pricedLinesMinor !== null
        ? Number(pricedLinesMinor) / 100
        : null;

  const candidate = {
    orderId: order.orderId,
    orderedAt: order.orderedAt,
    merchant: order.merchant ?? vendorName,
    currency,
    printedGrandTotal,
    lines: order.lines,
    payments: order.payments,
    ...(order.storedValueRefunds?.length
      ? {
          storedValueRefunds: [...order.storedValueRefunds].sort(
            (left, right) =>
              (left.reference < right.reference
                ? -1
                : left.reference > right.reference
                  ? 1
                  : 0) ||
              (left.creditedAt < right.creditedAt
                ? -1
                : left.creditedAt > right.creditedAt
                  ? 1
                  : 0) ||
              left.amount - right.amount,
          ),
        }
      : {}),
    ...(order.shipments?.length ? { shipments: order.shipments } : {}),
  };

  if (printedGrandTotal === null) {
    return importExtractionOutcome.parse({
      status: "needs_review",
      candidate,
      reason: "missing_total",
      detail: "Retailer capture did not include a printed grand total.",
    });
  }
  if (currency !== "USD") {
    return importExtractionOutcome.parse({
      status: "needs_review",
      candidate,
      reason: "foreign_currency",
      detail: `Retailer capture uses non-USD currency ${currency}.`,
    });
  }
  if (hasUnpricedLine) {
    return importExtractionOutcome.parse({
      status: "needs_review",
      candidate,
      reason: "unpriced_itemization",
      detail: "Retailer capture contains unpriced item lines.",
    });
  }
  if (
    pricedLinesMinor !== null &&
    pricedLinesMinor !== moneyToMinor(printedGrandTotal)
  ) {
    return importExtractionOutcome.parse({
      status: "needs_review",
      candidate,
      reason: "sum_mismatch",
      detail: "Retailer capture line sum does not equal printedGrandTotal.",
    });
  }
  return importExtractionOutcome.parse({
    status: "ready",
    candidate,
  });
}

type PreparedCaptureOrder = {
  raw: RetailerCaptureOrderInput;
  vendorId: VendorId;
  vendorAccountId: VendorAccountId | null;
  targetPurchaseId: PurchaseId | null;
  defaultProjectId: EntityId<"project"> | undefined;
  defaultOutingId: EntityId<"outing"> | undefined;
  primaryDocumentImageId: EntityId<"image"> | null;
  screenshotImageId: EntityId<"image"> | null;
  productResolutions:
    | Array<
        | { kind: "existing"; lineIndex: number; productId: ProductId }
        | { kind: "new"; lineIndex: number }
      >
    | undefined;
  orderKey: string;
  checksum: string;
  extraction: ImportExtractionOutcome;
};

/** One recorded capture, before anything settles it. */
export type RetailerCaptureIntakeItem = Omit<
  IngestRetailerCaptureItemOut,
  "settlementStatus" | "settlementReason" | "purchaseId"
> & { observationId: string };

type RetailerCaptureIntake = {
  ingestedCount: number;
  replayedCount: number;
  recordedDecisionCount: number;
  items: RetailerCaptureIntakeItem[];
};

/**
 * Durably record normalized retailer order captures as immutable kernel
 * evidence (`SourceOrderObservation` + `PurchasePaymentEvidence`). Nothing
 * settles later on its own: each caller settles what this records, as
 * `ingestAndSettleRetailerCaptures` does for a batch.
 */
export async function ingestRetailerCapture(
  db: Database,
  actor: ActorContext,
  memberPartyId: LedgerPartyId,
  input: IngestRetailerCaptureInput,
  deps?: {
    /** How the caller got these orders; absent when it cannot prove it. */
    route?: EvidenceRoute;
    appendOrderEvidence?: typeof appendOrderEvidence;
    decide?: (
      tx: Database,
      actor: ActorContext,
      decisions: CaptureDecisionInput[],
    ) => Promise<unknown>;
    requestLineEnrichment?: typeof requestOrderLineEnrichment;
    /** Park nothing on a held observation: the caller answers for its hold. */
    parkNothing?: boolean;
    /** The retained Email the orders were read from, instead of a capture.
     * `emailId` is null when the observation aggregates several emails. */
    mail?: { emailId: string | null; checksum: string };
    /**
     * Hold every order for review with this detail instead of letting it
     * settle (Browser Companion clips that failed a gate). The hold is
     * durable: no later reconcile books it until a member releases it.
     */
    reviewHold?: CaptureReviewHold;
    /**
     * The hold a receipt already waits under. A changed copy of it then waits
     * too, and files nothing for the order. Evidence already on a Purchase
     * keeps its state, but its new assignments wait like any held copy's.
     */
    findHold?: (
      tx: Database,
      receipt: {
        vendorId: VendorId;
        externalKey: string;
        orderId: string | null;
        orderedAt: string | null;
      },
    ) => Promise<CaptureReviewHold | null>;
  },
): Promise<RetailerCaptureIntake> {
  // Set-based ref resolution: at most one SELECT per distinct entity kind
  // across the entire batch (O(1) SQL queries regardless of order/line count).
  const vendorCodes = uniq(input.orders.map((order) => order.vendorId));
  const vendorAccountCodes = uniq(
    input.orders.flatMap((order) =>
      order.vendorAccountId ? [order.vendorAccountId] : [],
    ),
  );
  const targetPurchaseCodes = uniq(
    input.orders.flatMap((order) =>
      order.targetPurchaseId ? [order.targetPurchaseId] : [],
    ),
  );
  const defaultProjectCodes = uniq(
    input.orders.flatMap((order) =>
      order.defaultProjectId ? [order.defaultProjectId] : [],
    ),
  );
  const defaultOutingCodes = uniq(
    input.orders.flatMap((order) =>
      order.defaultOutingId ? [order.defaultOutingId] : [],
    ),
  );
  const imageCodes = uniq(
    input.orders.flatMap((order) => [
      ...(order.primaryDocumentImageId ? [order.primaryDocumentImageId] : []),
      ...(order.screenshotImageId ? [order.screenshotImageId] : []),
    ]),
  );
  const productCodes = uniq(
    input.orders.flatMap((order) =>
      (order.productResolutions ?? []).flatMap((resolution) =>
        resolution.kind === "existing" ? [resolution.productId] : [],
      ),
    ),
  );

  const [
    runsByCode,
    vendorsByCode,
    vendorAccountsByCode,
    purchaseIds,
    projectIds,
    outingIds,
    imageIds,
    productIds,
  ] = await Promise.all([
    resolveRowsOrThrow(db, "run", input.runId ? [input.runId] : []),
    resolveRowsOrThrow(db, "vendor", vendorCodes),
    resolveRowsOrThrow(db, "vendorAccount", vendorAccountCodes),
    resolveAllOrThrow(db, "purchase", targetPurchaseCodes),
    resolveAllOrThrow(db, "project", defaultProjectCodes),
    resolveAllOrThrow(db, "outing", defaultOutingCodes),
    resolveAllOrThrow(db, "image", imageCodes),
    resolveAllOrThrow(db, "product", productCodes),
  ]);

  const runRow = input.runId ? runsByCode.get(input.runId)! : null;
  const runId: RunId | null = runRow ? parseEntityId("run", runRow.id) : null;
  const runAccount = await readRunAccount(db, runRow?.vendorAccountId);

  const purchasesByCode = new Map(
    targetPurchaseCodes.map((code, index) => [code, purchaseIds[index]!]),
  );
  const projectsByCode = new Map(
    defaultProjectCodes.map((code, index) => [code, projectIds[index]!]),
  );
  const outingsByCode = new Map(
    defaultOutingCodes.map((code, index) => [code, outingIds[index]!]),
  );
  const imagesByCode = new Map(
    imageCodes.map((code, index) => [code, imageIds[index]!]),
  );
  const productsByCode = new Map(
    productCodes.map((code, index) => [code, productIds[index]!]),
  );

  const prepared: PreparedCaptureOrder[] = [];
  for (const order of input.orders) {
    const vendorRow = vendorsByCode.get(order.vendorId)!;
    const resolvedVendorId = parseEntityId("vendor", vendorRow.id);

    // An account is ownership evidence only when the capturing member owns
    // it at this Vendor; a mismatch is refused, never silently recorded.
    let resolvedAccountId: VendorAccountId | null = null;
    if (order.vendorAccountId) {
      const accountRow = vendorAccountsByCode.get(order.vendorAccountId)!;
      if (accountRow.vendorId !== resolvedVendorId) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `VendorAccount ${order.vendorAccountId} does not belong to Vendor ${order.vendorId}.`,
        );
      }
      if (accountRow.ledgerPartyId !== memberPartyId) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `VendorAccount ${order.vendorAccountId} belongs to another household member.`,
        );
      }
      resolvedAccountId = parseEntityId("vendorAccount", accountRow.id);
    }
    if (runAccount) {
      if (
        runAccount.accountPartyId !== memberPartyId ||
        runAccount.accountVendorId !== resolvedVendorId
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Run ${input.runId} is bound to a VendorAccount that is not this member's account at Vendor ${order.vendorId}.`,
        );
      }
      if (
        resolvedAccountId &&
        resolvedAccountId !== runAccount.vendorAccountId
      ) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `VendorAccount ${order.vendorAccountId} disagrees with the account Run ${input.runId} is bound to.`,
        );
      }
    }

    const targetPurchaseId = order.targetPurchaseId
      ? purchasesByCode.get(order.targetPurchaseId)!
      : null;
    const defaultProjectId = order.defaultProjectId
      ? projectsByCode.get(order.defaultProjectId)!
      : undefined;
    const defaultOutingId = order.defaultOutingId
      ? outingsByCode.get(order.defaultOutingId)!
      : undefined;
    const primaryDocumentImageId = order.primaryDocumentImageId
      ? imagesByCode.get(order.primaryDocumentImageId)!
      : null;
    const screenshotImageId = order.screenshotImageId
      ? imagesByCode.get(order.screenshotImageId)!
      : null;

    let productResolutions: PreparedCaptureOrder["productResolutions"];
    if (order.productResolutions?.length) {
      productResolutions = order.productResolutions.map((resolution) =>
        resolution.kind === "existing"
          ? {
              kind: "existing" as const,
              lineIndex: resolution.lineIndex,
              productId: productsByCode.get(resolution.productId)!,
            }
          : {
              kind: "new" as const,
              lineIndex: resolution.lineIndex,
            },
      );
    }

    const extraction = buildExtractionOutcome(
      order,
      vendorRow.name,
      deps?.reviewHold,
    );
    const orderKey = sourceOrderKey({
      vendorId: resolvedVendorId,
      orderId: order.orderId,
      orderLocator: order.orderLocator ?? order.source.externalKey,
    });
    // The hold is no part of the receipt's identity: the same receipt
    // clipped again, held or not, is the same observation (see
    // `withoutBrowserReviewHold`). A newly conflicting replay persists its
    // hold onto the observation in `appendOrderEvidence`, while a clean
    // replay never lifts an existing hold.
    const checksum =
      deps?.mail?.checksum ??
      order.source.checksum ??
      (await sha256CanonicalJson(
        jsonSnapshot.parse({
          vendorId: resolvedVendorId,
          externalKey: order.source.externalKey,
          orderKey,
          extraction: withoutBrowserReviewHold(extraction),
          primaryDocumentImageId,
          screenshotImageId,
        }),
      ));

    prepared.push({
      raw: order,
      vendorId: resolvedVendorId,
      vendorAccountId: resolvedAccountId,
      targetPurchaseId,
      defaultProjectId,
      defaultOutingId,
      primaryDocumentImageId,
      screenshotImageId,
      productResolutions,
      orderKey,
      checksum,
      extraction,
    });
  }

  return withTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const existingRows = await q
      .select({
        id: sourceOrderObservation.id,
        orderKey: sourceOrderObservation.orderKey,
        vendorId: sourceOrderObservation.vendorId,
        sourceKind: sourceOrderObservation.sourceKind,
        sourceExternalKey: sourceOrderObservation.sourceExternalKey,
        checksum: sourceOrderObservation.checksum,
        purchaseId: sourceOrderObservation.purchaseId,
      })
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.ledgerPartyId, memberPartyId),
          inArray(
            sourceOrderObservation.orderKey,
            prepared.map((item) => item.orderKey),
          ),
        ),
      );
    const existingIds = new Set(existingRows.map((row) => row.id));
    const waiting = new Map<PreparedCaptureOrder, ImportExtractionOutcome>();
    for (const item of deps?.findHold ? prepared : []) {
      const { externalKey } = item.raw.source;
      const hold = await deps!.findHold!(tx, {
        vendorId: item.vendorId,
        externalKey,
        orderId: item.raw.orderId,
        orderedAt: item.raw.orderedAt ?? null,
      });
      if (hold) waiting.set(item, holdForReview(item.extraction, hold));
    }

    const observations = await (
      deps?.appendOrderEvidence ?? appendOrderEvidence
    )(
      tx,
      prepared.map((item) => ({
        orderKey: item.orderKey,
        emailId: deps?.mail?.emailId ?? undefined,
        route: deps?.route,
        heldExtraction: waiting.get(item),
        input: {
          orderLocator: item.raw.orderLocator ?? item.raw.source.externalKey,
          targetPurchaseId: item.targetPurchaseId,
          defaultTrade: item.raw.defaultTrade,
          defaultProjectId: item.defaultProjectId,
          defaultOutingId: item.defaultOutingId,
          runId,
          ledgerPartyId: memberPartyId,
          vendorId: item.vendorId,
          vendorAccountId: item.vendorAccountId,
          source: {
            kind: deps?.mail ? "mail_message" : "vendor_export",
            externalKey: item.raw.source.externalKey,
            checksum: item.checksum,
          },
          extraction: item.extraction,
          primaryDocumentImageId: item.primaryDocumentImageId,
          screenshotImageId: item.screenshotImageId,
          ...(item.productResolutions
            ? { productResolutions: item.productResolutions }
            : {}),
        },
      })),
    );

    const targetOwnersByPurchase = new Map<string, string[]>();

    const decisionSubjects = new Set<string>();
    for (let index = 0; index < prepared.length; index++) {
      const item = prepared[index]!;
      const observation = observations[index]!;
      const event = orderEventKey(observation);
      decisionSubjects.add(event);
      decisionSubjects.add(`purchaseEvent:${event}`);
      decisionSubjects.add(heldDecisionSubject(observation.id));
      for (const owner of item.targetPurchaseId
        ? (targetOwnersByPurchase.get(item.targetPurchaseId) ?? [])
        : [])
        decisionSubjects.add(`purchaseEvent:${owner}`);
    }
    const existingDecisions = decisionSubjects.size
      ? await q
          .select({
            id: decision.id,
            subject: decision.subject,
            field: decision.field,
            kind: decision.kind,
            value: decision.value,
            at: decision.at,
          })
          .from(decision)
          .where(
            and(
              eq(decision.channel, "assignment"),
              inArray(decision.subject, [...decisionSubjects]),
            ),
          )
          .orderBy(desc(decision.at), desc(decision.id))
      : [];
    const latestBySubjectField = new Map<
      string,
      (typeof existingDecisions)[number]
    >();
    for (const row of existingDecisions) {
      const slot = `${row.subject}\0${row.field}`;
      if (!latestBySubjectField.has(slot)) latestBySubjectField.set(slot, row);
    }
    const latestDecision = (subjects: readonly string[], field: string) => {
      let best: (typeof existingDecisions)[number] | undefined;
      for (const subject of subjects) {
        const candidate = latestBySubjectField.get(`${subject}\0${field}`);
        if (
          candidate &&
          (!best ||
            candidate.at.getTime() > best.at.getTime() ||
            (candidate.at.getTime() === best.at.getTime() &&
              candidate.id > best.id))
        )
          best = candidate;
      }
      return best;
    };

    const decisions: CaptureDecisionInput[] = [];
    const assignmentsInBatch = new Map<string, string>();
    const items: RetailerCaptureIntakeItem[] = [];
    let ingestedCount = 0;
    let replayedCount = 0;

    for (let index = 0; index < prepared.length; index++) {
      const item = prepared[index]!;
      const observation = observations[index]!;
      const replayed = existingIds.has(observation.id);
      if (replayed) replayedCount++;
      else {
        ingestedCount++;
        existingIds.add(observation.id);
      }

      const event = orderEventKey(observation);
      const targetOwnerScopes = item.targetPurchaseId
        ? (targetOwnersByPurchase.get(item.targetPurchaseId) ?? [])
        : [];
      const scopeKeys = [
        ...new Set([
          event,
          ...orderPaymentKeys(observation),
          ...targetOwnerScopes,
        ]),
      ];
      const scopes = scopeKeys.map((key) => ({
        kind: "purchaseEvent",
        key,
      }));

      // A held capture decides nothing for the order until its member
      // releases it: every assignment parks under the observation alone.
      const parkedSubject =
        waiting.has(item) || isBrowserReviewHeld(observation.extraction)
          ? heldDecisionSubject(observation.id)
          : null;
      const itemDecisions: CaptureDecisionInput[] = [];
      const maybeAssign = (
        orderSubject: string,
        orderCheckSubjects: readonly string[],
        field: string,
        value: CaptureDecisionInput["value"],
      ) => {
        const subject = parkedSubject ?? orderSubject;
        if (parkedSubject && deps?.parkNothing) return;
        const checkSubjects = parkedSubject
          ? [parkedSubject]
          : orderCheckSubjects;
        const serialized = canonicalJson(jsonSnapshot.parse(value));
        const slot = `${subject}\0${field}`;
        const pending = checkSubjects
          .map((key) => assignmentsInBatch.get(`${key}\0${field}`))
          .filter((assignment) => assignment !== undefined);
        if (pending.some((assignment) => assignment !== serialized))
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `Capture batch has conflicting ${field} assignments for the same order. Review the assignments and resubmit.`,
          );
        assignmentsInBatch.set(slot, serialized);
        if (pending.length) return;
        const current = latestDecision(checkSubjects, field);
        if (
          current?.kind === "set" &&
          canonicalJson(jsonSnapshot.parse(current.value)) === serialized
        )
          return;
        itemDecisions.push({
          channel: "assignment",
          kind: "set",
          subject,
          field,
          value,
          scopes,
        });
      };

      if (item.targetPurchaseId) {
        maybeAssign(event, [event], "purchaseId", item.targetPurchaseId);
      }
      const subject = `purchaseEvent:${event}`;
      const scopeCheckSubjects = [
        subject,
        ...targetOwnerScopes.map((key) => `purchaseEvent:${key}`),
      ];
      for (const [field, value] of Object.entries({
        vendorAccountId: item.vendorAccountId ?? undefined,
        defaultTrade: item.raw.defaultTrade,
        defaultProjectId: item.defaultProjectId,
        defaultOutingId: item.defaultOutingId,
      })) {
        if (value !== undefined) {
          maybeAssign(subject, scopeCheckSubjects, field, value);
        }
      }
      for (const resolution of item.productResolutions ?? []) {
        if (resolution.kind !== "existing") continue;
        const binding = observation.productBindings.find(
          (row) => row.lineIndex === resolution.lineIndex,
        );
        maybeAssign(
          subject,
          scopeCheckSubjects,
          `line:${binding?.stableLineId ?? resolution.lineIndex}`,
          { kind: "existing", productId: resolution.productId },
        );
      }

      decisions.push(...itemDecisions);

      items.push({
        observationId: observation.id,
        externalKey: item.raw.source.externalKey,
        orderId: item.raw.orderId,
        checksum: item.checksum,
        vendorId: item.raw.vendorId,
        targetPurchaseId: item.raw.targetPurchaseId ?? null,
        status: replayed ? "replayed" : "ingested",
        extractionStatus:
          observation.extraction.status === "ready" ? "ok" : "needs_review",
        extractionReason:
          observation.extraction.status === "needs_review"
            ? observation.extraction.reason
            : observation.extraction.status === "unreadable"
              ? "unreadable"
              : null,
        recordedDecisionCount: itemDecisions.length,
      });
    }

    if (decisions.length) {
      await (deps?.decide ?? insertCaptureDecisions)(tx, actor, decisions);
    }

    // A capture that already reached a Purchase (a replay of one the kernel
    // converged) offers its line images as Product covers. The request is
    // recorded with this capture from the lines' Expense bindings, never their
    // titles; the cover Pass fetches it later and a failure never fails the
    // capture. A first capture gets the same request when it settles.
    const boundObservationIds = observations.flatMap((observation, index) =>
      observation.purchaseId &&
      prepared[index]!.raw.lines.some(
        (line) =>
          line.imageUrl || line.productUrl || line.sku || line.itemNumber,
      )
        ? [observation.id]
        : [],
    );
    if (boundObservationIds.length)
      await (deps?.requestLineEnrichment ?? requestOrderLineEnrichment)(tx, {
        observationIds: boundObservationIds,
      });

    return {
      ingestedCount,
      replayedCount,
      recordedDecisionCount: decisions.length,
      items,
    };
  });
}
