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
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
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
  resolveOrThrow,
  resolveRowOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { decide, type DecisionInput } from "~/server/kernel/api";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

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
): Promise<IngestRetailerCaptureOut> {
  const runId: RunId | null = input.runId
    ? await resolveOrThrow(db, "run", input.runId)
    : null;

  const prepared: PreparedCaptureOrder[] = [];
  for (const order of input.orders) {
    const vendorRow = await resolveRowOrThrow(db, "vendor", order.vendorId);
    const resolvedVendorId = parseEntityId("vendor", vendorRow.id);

    let resolvedAccountId: VendorAccountId | null = null;
    if (order.vendorAccountId) {
      const accountRow = await resolveRowOrThrow(
        db,
        "vendorAccount",
        order.vendorAccountId,
      );
      if (accountRow.vendorId !== resolvedVendorId) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `VendorAccount ${order.vendorAccountId} does not belong to Vendor ${order.vendorId}.`,
        );
      }
      resolvedAccountId = parseEntityId("vendorAccount", accountRow.id);
    }

    const targetPurchaseId = order.targetPurchaseId
      ? await resolveOrThrow(db, "purchase", order.targetPurchaseId)
      : null;
    const defaultProjectId = order.defaultProjectId
      ? await resolveOrThrow(db, "project", order.defaultProjectId)
      : undefined;
    const primaryDocumentImageId = order.primaryDocumentImageId
      ? await resolveOrThrow(db, "image", order.primaryDocumentImageId)
      : null;
    const screenshotImageId = order.screenshotImageId
      ? await resolveOrThrow(db, "image", order.screenshotImageId)
      : null;

    let productResolutions: PreparedCaptureOrder["productResolutions"];
    if (order.productResolutions?.length) {
      productResolutions = [];
      for (const resolution of order.productResolutions) {
        if (resolution.kind === "existing") {
          const productId = await resolveOrThrow(
            db,
            "product",
            resolution.productId,
          );
          productResolutions.push({
            kind: "existing",
            lineIndex: resolution.lineIndex,
            productId,
          });
        } else {
          productResolutions.push({
            kind: "new",
            lineIndex: resolution.lineIndex,
          });
        }
      }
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

    const observations = await appendOrderEvidence(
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
      const scopeKeys = [...new Set([event, ...orderPaymentKeys(observation)])];
      const scopes = scopeKeys.map((key) => ({
        kind: "purchaseEvent",
        key,
      }));
      for (const key of scopeKeys) allQueuedScopes.add(key);

      if (!replayed) {
        if (item.targetPurchaseId) {
          decisions.push({
            channel: "assignment",
            kind: "set",
            subject: event,
            field: "purchaseId",
            value: item.targetPurchaseId,
            scopes,
          });
        }
        const subject = `purchaseEvent:${event}`;
        for (const [field, value] of Object.entries({
          vendorAccountId: item.vendorAccountId ?? undefined,
          defaultTrade: item.raw.defaultTrade,
          defaultProjectId: item.defaultProjectId,
        })) {
          if (value !== undefined) {
            decisions.push({
              channel: "assignment",
              kind: "set",
              subject,
              field,
              value,
              scopes,
            });
          }
        }
      }

      items.push({
        externalKey: item.raw.source.externalKey,
        orderId: item.raw.orderId,
        checksum: item.checksum,
        vendorId: item.raw.vendorId,
        targetPurchaseId: item.raw.targetPurchaseId ?? null,
        status: replayed ? "replayed" : "ingested",
        queuedScopeCount: scopeKeys.length,
      });
    }

    if (decisions.length) {
      await decide(tx, actor, decisions);
    }

    await wakeAfterCommit(tx);

    return {
      ingestedCount,
      replayedCount,
      queuedScopes: allQueuedScopes.size,
      items,
    };
  });
}
