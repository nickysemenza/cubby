import type { ActorContext } from "@cubby/schemas/context";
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
  importExtractionOutcome,
  type ImportExtractionOutcome,
} from "@cubby/schemas/purchase-import";
import type {
  IngestRetailerCaptureInput,
  IngestRetailerCaptureItemOut,
  IngestRetailerCaptureOut,
  RetailerCaptureOrderInput,
} from "@cubby/schemas/retailer-capture";
import { moneyToMinor } from "@cubby/shared";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { uniq } from "es-toolkit";

import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { decision, recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import {
  appendOrderEvidence,
  orderEventKey,
  orderPaymentKeys,
} from "~/server/domains/purchase-import/repo/order-evidence";
import { sourceOrderKey } from "~/server/domains/purchase-import/repo/source-order-key";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveAllOrThrow,
  resolveOrThrow,
  resolveRowsOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { decide } from "~/server/kernel/api";
import type { DecisionInput } from "~/server/kernel/declare";
import { wakeAfterCommit } from "~/server/kernel/wake";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

function buildExtractionOutcome(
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

/**
 * Durably record normalized retailer order captures as immutable kernel
 * evidence (`SourceOrderObservation` + `PurchasePaymentEvidence`) and wake the
 * background kernel runner for asynchronous convergence.
 */
export async function ingestRetailerCapture(
  db: Database,
  actor: ActorContext,
  memberPartyId: LedgerPartyId,
  input: IngestRetailerCaptureInput,
  deps?: {
    appendOrderEvidence?: typeof appendOrderEvidence;
    decide?: typeof decide;
    wakeAfterCommit?: typeof wakeAfterCommit;
  },
): Promise<IngestRetailerCaptureOut> {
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
    runId,
    vendorsByCode,
    vendorAccountsByCode,
    purchaseIds,
    projectIds,
    imageIds,
    productIds,
  ] = await Promise.all([
    input.runId
      ? resolveOrThrow(db, "run", input.runId)
      : Promise.resolve<RunId | null>(null),
    resolveRowsOrThrow(db, "vendor", vendorCodes),
    resolveRowsOrThrow(db, "vendorAccount", vendorAccountCodes),
    resolveAllOrThrow(db, "purchase", targetPurchaseCodes),
    resolveAllOrThrow(db, "project", defaultProjectCodes),
    resolveAllOrThrow(db, "image", imageCodes),
    resolveAllOrThrow(db, "product", productCodes),
  ]);

  const purchasesByCode = new Map(
    targetPurchaseCodes.map((code, index) => [code, purchaseIds[index]!]),
  );
  const projectsByCode = new Map(
    defaultProjectCodes.map((code, index) => [code, projectIds[index]!]),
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

    let resolvedAccountId: VendorAccountId | null = null;
    if (order.vendorAccountId) {
      const accountRow = vendorAccountsByCode.get(order.vendorAccountId)!;
      if (accountRow.vendorId !== resolvedVendorId) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `VendorAccount ${order.vendorAccountId} does not belong to Vendor ${order.vendorId}.`,
        );
      }
      resolvedAccountId = parseEntityId("vendorAccount", accountRow.id);
    }

    const targetPurchaseId = order.targetPurchaseId
      ? purchasesByCode.get(order.targetPurchaseId)!
      : null;
    const defaultProjectId = order.defaultProjectId
      ? projectsByCode.get(order.defaultProjectId)!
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

    const extraction = buildExtractionOutcome(order, vendorRow.name);
    const orderKey = sourceOrderKey({
      vendorId: resolvedVendorId,
      orderId: order.orderId,
      orderLocator: order.orderLocator ?? order.source.externalKey,
    });
    const checksum =
      order.source.checksum ??
      (await sha256CanonicalJson(
        jsonSnapshot.parse({
          vendorId: resolvedVendorId,
          externalKey: order.source.externalKey,
          orderKey,
          extraction,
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

    const observations = await (
      deps?.appendOrderEvidence ?? appendOrderEvidence
    )(
      tx,
      prepared.map((item) => ({
        orderKey: item.orderKey,
        input: {
          orderLocator: item.raw.orderLocator ?? item.raw.source.externalKey,
          targetPurchaseId: item.targetPurchaseId,
          defaultTrade: item.raw.defaultTrade,
          defaultProjectId: item.defaultProjectId,
          runId,
          ledgerPartyId: memberPartyId,
          vendorId: item.vendorId,
          vendorAccountId: item.vendorAccountId,
          source: {
            kind: "vendor_export" as const,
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

    const targetPurchaseIds = [
      ...new Set(
        prepared.flatMap((item) =>
          item.targetPurchaseId ? [item.targetPurchaseId] : [],
        ),
      ),
    ];
    const targetOwnerRows = targetPurchaseIds.length
      ? await q
          .select({
            entityId: recordKey.entityId,
            scopeKey: recordKey.scopeKey,
          })
          .from(recordKey)
          .where(
            and(
              eq(recordKey.scopeKind, "purchaseEvent"),
              eq(recordKey.entity, "purchase"),
              inArray(recordKey.entityId, targetPurchaseIds),
              isNull(recordKey.rejectedAt),
              isNull(recordKey.mergedAt),
            ),
          )
      : [];
    const targetOwnersByPurchase = new Map<string, string[]>();
    for (const row of targetOwnerRows) {
      const owners = targetOwnersByPurchase.get(row.entityId) ?? [];
      if (!owners.includes(row.scopeKey)) owners.push(row.scopeKey);
      targetOwnersByPurchase.set(row.entityId, owners);
    }

    const decisionSubjects = new Set<string>();
    for (let index = 0; index < prepared.length; index++) {
      const item = prepared[index]!;
      const observation = observations[index]!;
      const event = orderEventKey(observation);
      decisionSubjects.add(event);
      decisionSubjects.add(`purchaseEvent:${event}`);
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

    const decisions: DecisionInput[] = [];
    const allQueuedScopes = new Set<string>();
    const items: IngestRetailerCaptureItemOut[] = [];
    let ingestedCount = 0;
    let replayedCount = 0;

    for (let index = 0; index < prepared.length; index++) {
      const item = prepared[index]!;
      const observation = observations[index]!;
      const replayed = existingIds.has(observation.id);
      if (replayed) replayedCount++;
      else ingestedCount++;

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

      const itemDecisions: DecisionInput[] = [];
      const maybeAssign = (
        subject: string,
        checkSubjects: readonly string[],
        field: string,
        value: DecisionInput["value"],
      ) => {
        const current = latestDecision(checkSubjects, field);
        if (
          current?.kind === "set" &&
          canonicalJson(jsonSnapshot.parse(current.value)) ===
            canonicalJson(jsonSnapshot.parse(value))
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
      const queuedForItem =
        !replayed || itemDecisions.length > 0 ? scopeKeys : [];
      for (const key of queuedForItem) allQueuedScopes.add(key);

      items.push({
        externalKey: item.raw.source.externalKey,
        orderId: item.raw.orderId,
        checksum: item.checksum,
        vendorId: item.raw.vendorId,
        targetPurchaseId: item.raw.targetPurchaseId ?? null,
        status: replayed ? "replayed" : "ingested",
        recordedDecisionCount: itemDecisions.length,
        queuedScopeCount: queuedForItem.length,
      });
    }

    if (decisions.length) {
      await (deps?.decide ?? decide)(tx, actor, decisions);
    }

    if (ingestedCount > 0 || decisions.length > 0) {
      await (deps?.wakeAfterCommit ?? wakeAfterCommit)(tx);
    }

    return {
      ingestedCount,
      replayedCount,
      recordedDecisionCount: decisions.length,
      queuedScopes: allQueuedScopes.size,
      reconciledScopes: 0,
      ledgerChangesApplied: false,
      items,
    };
  });
}
