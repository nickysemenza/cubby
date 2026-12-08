import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import {
  importExtractionOutcome,
  type RetainedImportWriterInput,
} from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { readResponseWithLimit } from "@cubby/shared/external-fetch";
import { and, eq, or, inArray, isNull, sql, type SQL } from "drizzle-orm";

import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { requestedRows } from "~/server/db/helpers/requested";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  image,
  orderMail,
  sourceOrderObservation,
  purchasePaymentEvidence,
} from "~/server/db/schema";
import {
  emailEvidence,
  mailOwnerUserIdSql,
} from "~/server/domains/email/repo/email-evidence";
import { updateEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { paymentAmountKey } from "~/server/domains/financial-transaction/policy/payment-amount-key";
import {
  BLANK_CAPTURE_MAX_BYTES,
  captureContent,
} from "~/server/domains/image/policy/blank-capture";
import {
  orderEventKey,
  orderPaymentKeys,
  sameOrderOriginal,
  orderIdentityTokens,
} from "~/server/domains/purchase-money/policy/payment-keys";
import { resolveOrderScopeKeys } from "~/server/domains/purchase-money/repo/order-aliases";
import { sourceObservationIdentitySql } from "~/server/domains/purchase-money/repo/source-observation-identity";
import { createAppError } from "~/server/errors/app-error";
import { append } from "~/server/kernel/api";
import {
  defineEvidence,
  evidenceRow,
  rowKey,
  type ScopeReads,
} from "~/server/kernel/declare";
import { withHouseholdWriteDatabase } from "~/server/kernel/household-write";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";
export {
  emailEvidence,
  mailOwnerUserIdSql,
} from "~/server/domains/email/repo/email-evidence";
export {
  orderEventKey,
  orderPaymentKeys,
} from "~/server/domains/purchase-money/policy/payment-keys";

export async function appendEmailIdentity(
  db: Database,
  options: {
    where: SQL | undefined;
    values(): Omit<typeof email.$inferInsert, "shortcode">;
  },
) {
  if (!options.where)
    throw new Error("Email identity requires an exact source predicate");
  const q = repositoryQueries(db);
  const [existing] = await q.select().from(email).where(options.where).limit(1);
  if (existing) return { row: existing, created: false };
  const values = options.values();
  const id = values.id ?? parseEntityId("email", crypto.randomUUID());
  const {
    classification,
    classificationStage,
    classificationReason,
    classificationVersion,
    ...identity
  } = values;
  const facts = await append(db, [
    evidenceRow(emailEvidence, { ...identity, id }),
  ]);
  const [row] = await q.select().from(email).where(options.where).limit(1);
  if (!row) throw new Error("Appended Email identity is missing");
  if (facts.some((fact) => fact.id === id) && classification !== undefined) {
    const [projected] = await updateEmailStateWhere(
      db,
      {
        classification,
        classificationStage,
        classificationReason,
        classificationVersion,
      },
      eq(email.id, id),
    );
    return { row: projected ?? row, created: true };
  }
  return { row, created: facts.some((fact) => fact.id === id) };
}

export const mailOriginalEvidence = defineEvidence({
  kind: "mailOriginal",
  table: orderMail,
  content: ({
    ledgerPartyId,
    vendorId,
    rawChecksum,
    contentObjectKey,
    hasRetainedText,
    hasRetainedBody,
  }) => ({
    ledgerPartyId,
    vendorId,
    rawChecksum,
    contentObjectKey,
    hasRetainedText,
    hasRetainedBody,
  }),
  keys: (row) => [
    rowKey("OrderMail", row.id),
    `mail:checksum:${row.rawChecksum}`,
  ],
  discovers: () => [],
  ownership: {
    key: sql`${orderMail.ledgerPartyId}`,
    userId: mailOwnerUserIdSql(sql`${orderMail.ledgerPartyId}`),
  },
});

export const orderClaimPurchaseKey = (claim: string, purchase: string) =>
  `order-claim-purchase:${claim}:${purchase}`;

/** Follow Vendor identity for routing without changing the original capture. */
export async function withOrderVendors<T extends { vendorId: string }>(
  reads: ScopeReads,
  orders: readonly T[],
): Promise<(T & { orderVendorId: string })[]> {
  const vendors = new Map<string, typeof entityIdentity.$inferSelect>();
  let ids = [...new Set(orders.map(({ vendorId }) => vendorId))];
  while (ids.length) {
    const rows = await reads.rows(entityIdentity, ids);
    for (const [id, row] of rows) vendors.set(id, row);
    ids = [
      ...new Set(
        [...rows.values()].flatMap(({ mergedIntoId }) =>
          mergedIntoId && !vendors.has(mergedIntoId) ? [mergedIntoId] : [],
        ),
      ),
    ];
  }
  return orders.map((order) => {
    let vendorId = order.vendorId;
    const seen = new Set([vendorId]);
    for (;;) {
      const next = vendors.get(vendorId)?.mergedIntoId;
      if (!next || vendors.get(next)?.kind !== "vendor" || seen.has(next))
        break;
      seen.add(next);
      vendorId = next;
    }
    return { ...order, orderVendorId: vendorId };
  });
}

/** The accepted extraction is the order fact; the raw original is only its source. */
export const orderEvidence = defineEvidence({
  kind: "orderObservation",
  table: sourceOrderObservation,
  content: ({
    orderKey,
    ledgerPartyId,
    sourceKind,
    purchaseId,
    vendorId,
    extraction,
    productBindings,
    primaryDocumentImageId,
    screenshotImageId,
  }) =>
    jsonSnapshot.parse({
      orderKey,
      ledgerPartyId,
      sourceKind,
      purchaseId,
      vendorId,
      extraction,
      productBindings,
      primaryDocument: Boolean(primaryDocumentImageId),
      screenshot: Boolean(screenshotImageId),
    }),
  keys: (row) => [
    rowKey("SourceOrderObservation", row.id),
    orderEventKey(row),
    ...orderIdentityTokens(row.extraction.candidate)
      .filter((token) => token !== row.orderScopeKey)
      .map((token) => `order-identity:${row.vendorId}:${token}`),
    ...(row.sourceClaimId && row.purchaseId
      ? [orderClaimPurchaseKey(row.sourceClaimId, row.purchaseId)]
      : []),
    ...(row.emailId ? [rowKey("Email", row.emailId)] : []),
    ...orderPaymentKeys(row),
  ],
  discovers: (row) => [
    { kind: "purchaseEvent", key: orderEventKey(row) },
    ...orderPaymentKeys(row).map((key) => ({ kind: "purchaseEvent", key })),
    ...(row.emailId ? [{ kind: "emailState", key: row.emailId }] : []),
  ],
  ownership: {
    key: sql`${sourceOrderObservation.ledgerPartyId}`,
    userId: mailOwnerUserIdSql(sql`${sourceOrderObservation.ledgerPartyId}`),
  },
});

export const retainedPaymentEvidence = defineEvidence({
  kind: "retainedPayment",
  table: purchasePaymentEvidence,
  content: ({
    purchaseId,
    evidenceIndex,
    amountMinor,
    chargedAt,
    cardLastFour,
    tender,
    description,
  }) => ({
    purchaseId,
    evidenceIndex,
    amountMinor: amountMinor.toString(),
    chargedAt: chargedAt?.toISOString() ?? null,
    cardLastFour,
    tender,
    description,
  }),
  keys: (row) => [
    rowKey("PurchasePaymentEvidence", row.id),
    paymentAmountKey(row.amountMinor),
  ],
  discovers: (row) => [
    { kind: "purchaseEvent", key: paymentAmountKey(row.amountMinor) },
  ],
});

type OrderEvidenceInput = {
  input: Omit<RetainedImportWriterInput, "runId"> & {
    runId: RetainedImportWriterInput["runId"] | null;
  };
  orderKey: string;
  emailId?: string | null;
  answerHash?: string | null;
  retainedSubject?: {
    sourceClaimId: string;
    purchaseId: PurchaseId;
  };
};

/** Append accepted Email, export and receipt-photo facts before booking. */
export async function appendOrderEvidence(
  db: Database,
  inputs: readonly OrderEvidenceInput[],
) {
  if (!inputs.length) return [];
  return withHouseholdWriteDatabase(db, (tx) =>
    appendOrderEvidenceInTransaction(tx, inputs),
  );
}

async function appendOrderEvidenceInTransaction(
  db: Database,
  inputs: readonly OrderEvidenceInput[],
) {
  const orders = inputs.map(({ input }) => ({
    vendorId: input.vendorId,
    extraction: importExtractionOutcome.parse(input.extraction),
  }));
  const scopeKeys = await resolveOrderScopeKeys(db, orders);
  const rows = await Promise.all(
    inputs.map(
      async (
        { input, orderKey, emailId, answerHash, retainedSubject },
        index,
      ) => {
        const { extraction } = orders[index]!;
        // Preparation handles belong to one request. Source line identities must
        // survive a replay with different handles and preserve duplicate lines.
        const lineHashes = await Promise.all(
          (extraction.candidate?.lines ?? []).map((line) =>
            sha256CanonicalJson(jsonSnapshot.parse(line)),
          ),
        );
        const occurrences = new Map<string, number>();
        const productBindings = (extraction.candidate?.lines ?? []).map(
          (_, lineIndex) => {
            const resolution = input.productResolutions?.find(
              (row) => row.lineIndex === lineIndex,
            );
            const hash = lineHashes[lineIndex]!;
            const occurrence = occurrences.get(hash) ?? 0;
            occurrences.set(hash, occurrence + 1);
            return {
              lineIndex,
              stableLineId: `${hash}:${occurrence}`,
              createProduct: resolution?.kind === "new",
              productId:
                resolution?.kind === "existing" ? resolution.productId : null,
            };
          },
        );
        const contentFingerprint = await sha256CanonicalJson(
          jsonSnapshot.parse({
            extraction,
            productBindings,
            primaryDocumentImageId: input.primaryDocumentImageId,
            screenshotImageId: input.screenshotImageId,
          }),
        );
        return evidenceRow(orderEvidence, {
          ...retainedSubject,
          ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
          vendorId: parseEntityId("vendor", input.vendorId),
          orderKey,
          orderScopeKey: scopeKeys[index],
          sourceKind: input.source.kind,
          sourceExternalKey: input.source.externalKey,
          emailId: emailId ? parseEntityId("email", emailId) : null,
          answerHash: answerHash ?? null,
          runId: input.runId,
          checksum: input.source.checksum,
          extraction,
          productBindings,
          primaryDocumentImageId: input.primaryDocumentImageId,
          screenshotImageId: input.screenshotImageId,
          contentFingerprint,
          createdAt: new Date(),
        });
      },
    ),
  );
  const readCandidates = () =>
    repositoryQueries(db)
      .select()
      .from(sourceOrderObservation)
      .where(
        inArray(
          sourceOrderObservation.orderKey,
          inputs.map((row) => row.orderKey),
        ),
      )
      .orderBy(sourceOrderObservation.createdAt, sourceOrderObservation.id);
  const unboundInputs = new Set(
    rows
      .filter(
        (_, index) => inputs[index]!.input.productResolutions === undefined,
      )
      .map((row) => row.values),
  );
  const matches = (
    row: typeof sourceOrderObservation.$inferSelect,
    values: (typeof rows)[number]["values"],
  ) =>
    row.ledgerPartyId === values.ledgerPartyId &&
    row.vendorId === values.vendorId &&
    row.orderKey === values.orderKey &&
    row.sourceKind === values.sourceKind &&
    (row.sourceExternalKey === values.sourceExternalKey ||
      (values.sourceClaimId != null &&
        row.sourceClaimId === values.sourceClaimId)) &&
    row.checksum === values.checksum &&
    (row.contentFingerprint === values.contentFingerprint ||
      (unboundInputs.has(values) &&
        canonicalJson(jsonSnapshot.parse(row.extraction)) ===
          canonicalJson(jsonSnapshot.parse(values.extraction)) &&
        row.primaryDocumentImageId === values.primaryDocumentImageId &&
        row.screenshotImageId === values.screenshotImageId));
  const previous = await readCandidates();
  // Retained claim ownership is not another source observation. Reuse the
  // exact immutable fact before append, including after a Vendor merge.
  const appended = rows.filter(
    ({ values }) => !previous.some((row) => matches(row, values)),
  );
  // Only new facts are checked: an accepted fact replays as it was recorded.
  await refuseBlankPrimaryDocuments(
    db,
    appended.flatMap(({ values }) =>
      typeof values.primaryDocumentImageId === "string"
        ? [values.primaryDocumentImageId]
        : [],
    ),
  );
  await append(db, appended);
  const candidates = await readCandidates();
  // A later repair of the same source and order is distinct accepted evidence;
  // callers must receive exactly the immutable facts they just supplied.
  const observations = rows.map(({ values }) => {
    const observation = candidates.find((row) => matches(row, values));
    if (!observation) throw new Error("Accepted extraction is missing");
    return observation;
  });
  await appendOrderPayments(db, observations);
  return observations;
}

const readCaptureBytes = async (key: string) => {
  const response = await getS3Object(key);
  if (!response.ok)
    throw new Error(
      `Primary document read failed: ${response.status} ${response.statusText}`,
    );
  return readResponseWithLimit(response, BLANK_CAPTURE_MAX_BYTES);
};

/**
 * A browser capture can retain only an empty page. It is not the order's
 * document, so it never counts as one: the capture stays retained with its
 * history and the caller learns which document is missing. A usable
 * replacement passes the same check before it counts.
 */
async function refuseBlankPrimaryDocuments(
  db: Database,
  imageIds: readonly string[],
) {
  if (!imageIds.length) return;
  const captures = await repositoryQueries(db)
    .select({
      shortcode: image.shortcode,
      key: image.key,
      size: image.size,
      contentType: image.contentType,
    })
    .from(image)
    .where(
      and(
        inArray(
          image.id,
          imageIds.map((id) => parseEntityId("image", id)),
        ),
        eq(image.status, "UPLOADED"),
        isNull(image.deletedAt),
      ),
    );
  for (const capture of captures) {
    if (capture.size > BLANK_CAPTURE_MAX_BYTES) continue;
    let content;
    try {
      content = await captureContent(
        await readCaptureBytes(capture.key),
        capture.contentType,
      );
    } catch {
      // SILENT: an unreadable original keeps its prior standing; storage
      // verification owns missing bytes, and this check only demotes blanks.
      continue;
    }
    if (content === "blank")
      throw createAppError(
        "ORDER_PRIMARY_DOCUMENT_BLANK",
        `Primary document ${capture.shortcode} is a blank browser capture (an empty page), so it is not this order's document. It stays retained; recapture the order page and attach that, or prepare the order without primaryDocumentImageId.`,
      );
  }
}

/** Publish payment facts from already captured bytes without duplicating the capture. */
export async function appendOrderPayments(
  db: Database,
  observations: readonly (typeof sourceOrderObservation.$inferSelect)[],
): Promise<void> {
  const identities = requestedRows(
    observations.map((row) => ({
      ledgerPartyId: row.ledgerPartyId,
      vendorId: row.vendorId,
      sourceKind: row.sourceKind,
      sourceExternalKey: row.sourceExternalKey,
      orderKey: row.orderKey,
      checksum: row.checksum,
    })),
    {
      ledgerPartyId: "uuid",
      vendorId: "uuid",
      sourceKind: "text",
      sourceExternalKey: "text",
      orderKey: "text",
      checksum: "text",
    },
    "wanted",
  );
  const originalPayments = observations.length
    ? await repositoryQueries(db)
        .select({
          payment: purchasePaymentEvidence,
          original: sourceOrderObservation,
        })
        .from(sourceOrderObservation)
        .innerJoin(
          purchasePaymentEvidence,
          or(
            eq(
              purchasePaymentEvidence.orderObservationId,
              sourceOrderObservation.id,
            ),
            and(
              isNull(purchasePaymentEvidence.orderObservationId),
              eq(
                purchasePaymentEvidence.sourceClaimId,
                sourceOrderObservation.sourceClaimId,
              ),
              sourceObservationIdentitySql(
                "purchase",
                sourceOrderObservation.purchaseId,
                purchasePaymentEvidence.purchaseId,
              ),
            ),
          ),
        ).where(sql`EXISTS (SELECT 1 FROM ${identities.from}
          WHERE ${sourceOrderObservation.ledgerPartyId} = ${identities.col("ledgerPartyId")}
            AND ${sourceOrderObservation.vendorId} = ${identities.col("vendorId")}
            AND ${sourceOrderObservation.sourceKind} = ${identities.col("sourceKind")}
            AND ${sourceOrderObservation.sourceExternalKey} = ${identities.col("sourceExternalKey")}
            AND ${sourceOrderObservation.orderKey} = ${identities.col("orderKey")}
            AND ${sourceOrderObservation.checksum} = ${identities.col("checksum")})`)
    : [];
  const plannedPayments: {
    original: (typeof observations)[number];
    evidenceIndex: number;
  }[] = [];
  await append(
    db,
    observations.flatMap((observation) =>
      observation.extraction.candidate?.currency !== "USD"
        ? []
        : (observation.extraction.candidate?.payments ?? []).flatMap(
            (payment, evidenceIndex) => {
              if (
                plannedPayments.some(
                  (held) =>
                    held.evidenceIndex === evidenceIndex &&
                    sameOrderOriginal(held.original, observation),
                ) ||
                originalPayments.some(
                  (held) =>
                    sameOrderOriginal(held.original, observation) &&
                    held.payment.evidenceIndex === evidenceIndex &&
                    held.payment.amountMinor === moneyToMinor(payment.amount) &&
                    (held.payment.chargedAt?.getTime() ?? null) ===
                      (payment.chargedAt
                        ? new Date(payment.chargedAt).getTime()
                        : null) &&
                    held.payment.cardLastFour ===
                      (payment.cardLastFour ?? null) &&
                    held.payment.tender === (payment.tender ?? "unknown"),
                )
              )
                return [];
              plannedPayments.push({ original: observation, evidenceIndex });
              return [
                evidenceRow(retainedPaymentEvidence, {
                  orderObservationId: observation.id,
                  amountMinor: moneyToMinor(payment.amount),
                  chargedAt: payment.chargedAt
                    ? new Date(payment.chargedAt)
                    : null,
                  cardLastFour: payment.cardLastFour ?? null,
                  tender: payment.tender ?? "unknown",
                  description: payment.description ?? null,
                  evidenceIndex,
                }),
              ];
            },
          ),
    ),
  );
}
