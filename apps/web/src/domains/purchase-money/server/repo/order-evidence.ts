import type { EvidenceRoute } from "@cubby/schemas/data-sources";
import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import {
  holdForReview,
  importExtractionOutcome,
  type ImportExtractionOutcome,
  withoutBrowserReviewHold,
  type RetainedImportWriterInput,
} from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, or, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { groupBy, isEqual } from "es-toolkit";

import { updateEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import {
  BLANK_CAPTURE_MAX_BYTES,
  captureContent,
} from "~/domains/image/server/policy/blank-capture";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  orderObservationFactKeys,
  sameOrderOriginal,
} from "~/domains/purchase-money/server/policy/payment-keys";
import { resolveOrderScopeKeys } from "~/domains/purchase-money/server/repo/order-aliases";
import { sourceObservationIdentitySql } from "~/domains/purchase-money/server/repo/source-observation-identity";
import { getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db/database";
import { MAIL_BATCH_PREFIX } from "~/server/db/helpers/order-source-revision";
import { requestedRows } from "~/server/db/helpers/requested";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  image,
  sourceOrderObservation,
  purchasePaymentEvidence,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { readResponseWithLimit } from "~/server/external-fetch";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

export { mailOwnerUserIdSql } from "~/domains/email/server/repo/email-evidence";
export {
  orderEventKey,
  orderPaymentKeys,
} from "~/domains/purchase-money/server/policy/payment-keys";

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
  let inserted = false;
  try {
    await insertWithShortcode(db, "email", { ...identity, id });
    inserted = true;
  } catch (error) {
    // Re-read below on concurrent unique insert.
    const [raced] = await q.select().from(email).where(options.where).limit(1);
    if (!raced) throw error;
  }
  const [row] = await q.select().from(email).where(options.where).limit(1);
  if (!row) throw new Error("Appended Email identity is missing");
  if (inserted && classification !== undefined) {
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
  return { row, created: inserted };
}

export const orderClaimPurchaseKey = (claim: string, purchase: string) =>
  `order-claim-purchase:${claim}:${purchase}`;

type OrderEvidenceInput = {
  input: Omit<RetainedImportWriterInput, "runId"> & {
    runId: RetainedImportWriterInput["runId"] | null;
  };
  orderKey: string;
  emailId?: string | null;
  /** How a real entry point got this evidence. Never part of its identity. */
  route?: EvidenceRoute | null;
  /** Stored instead, unless this is a replay of evidence already booked. */
  heldExtraction?: ImportExtractionOutcome;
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
  const primaryDocumentImageIds = [
    ...new Set(
      inputs.flatMap(({ input }) =>
        typeof input.primaryDocumentImageId === "string"
          ? [input.primaryDocumentImageId]
          : [],
      ),
    ),
  ];
  await refuseBlankPrimaryDocuments(db, primaryDocumentImageIds);
  return withMoneyLock(db, (tx) =>
    appendOrderEvidenceInTransaction(tx, inputs),
  );
}

async function appendOrderEvidenceInTransaction(
  db: Database,
  inputs: readonly OrderEvidenceInput[],
) {
  const orders = inputs.map(({ input }) => ({
    vendorId: input.vendorId,
    ledgerPartyId: input.ledgerPartyId,
    extraction: importExtractionOutcome.parse(input.extraction),
  }));
  const scopeKeys = await resolveOrderScopeKeys(db, orders);
  const rows = await Promise.all(
    inputs.map(async (entry, index) => {
      const { input, orderKey, emailId, retainedSubject } = entry;
      const { extraction } = orders[index]!;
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
      // A Browser Companion hold gates booking; it is not content. The
      // same receipt clipped again, held or not, is this observation: a
      // clean replay never clears a hold, while a newly held replay
      // attaches its durable hold below.
      const contentFingerprint = await sha256CanonicalJson(
        jsonSnapshot.parse({
          extraction: withoutBrowserReviewHold(extraction),
          productBindings,
          primaryDocumentImageId: input.primaryDocumentImageId,
          screenshotImageId: input.screenshotImageId,
        }),
      );
      const observation = {
        ...retainedSubject,
        ledgerPartyId: parseEntityId("ledgerParty", input.ledgerPartyId),
        vendorId: parseEntityId("vendor", input.vendorId),
        orderKey,
        orderScopeKey: scopeKeys[index],
        sourceKind: input.source.kind,
        sourceExternalKey: input.source.externalKey,
        emailId: emailId ? parseEntityId("email", emailId) : null,
        answerHash: null as string | null,
        runId: input.runId,
        checksum: input.source.checksum,
        extraction,
        productBindings,
        primaryDocumentImageId: input.primaryDocumentImageId,
        screenshotImageId: input.screenshotImageId,
        contentFingerprint,
        route: entry.route ?? null,
        createdAt: new Date(),
      };
      return {
        ...observation,
        factKeys: orderObservationFactKeys({
          ...observation,
          sourceClaimId: observation.sourceClaimId ?? null,
        }),
      } satisfies typeof sourceOrderObservation.$inferInsert;
    }),
  );
  const readCandidates = () =>
    repositoryQueries(db)
      .select()
      .from(sourceOrderObservation)
      .where(
        and(
          inArray(
            sourceOrderObservation.orderKey,
            inputs.map((row) => row.orderKey),
          ),
          inArray(
            sourceOrderObservation.ledgerPartyId,
            rows.map((row) => row.ledgerPartyId),
          ),
        ),
      )
      .orderBy(sourceOrderObservation.createdAt, sourceOrderObservation.id);
  const unboundInputs = new Set(
    rows.filter(
      (_, index) => inputs[index]!.input.productResolutions === undefined,
    ),
  );
  const sameSource = (
    row: typeof sourceOrderObservation.$inferSelect,
    values: (typeof rows)[number],
  ) =>
    row.ledgerPartyId === values.ledgerPartyId &&
    row.vendorId === values.vendorId &&
    row.orderKey === values.orderKey &&
    row.sourceKind === values.sourceKind &&
    (row.sourceExternalKey === values.sourceExternalKey ||
      (values.sourceClaimId != null &&
        row.sourceClaimId === values.sourceClaimId)) &&
    row.checksum === values.checksum;
  const sameContent = (
    row: typeof sourceOrderObservation.$inferSelect,
    values: (typeof rows)[number],
  ) =>
    canonicalJson(
      jsonSnapshot.parse(withoutBrowserReviewHold(row.extraction)),
    ) ===
      canonicalJson(
        jsonSnapshot.parse(withoutBrowserReviewHold(values.extraction)),
      ) &&
    row.primaryDocumentImageId === values.primaryDocumentImageId &&
    row.screenshotImageId === values.screenshotImageId;
  const matches = (
    row: typeof sourceOrderObservation.$inferSelect,
    values: (typeof rows)[number],
  ) =>
    sameSource(row, values) &&
    (row.contentFingerprint === values.contentFingerprint ||
      (unboundInputs.has(values) && sameContent(row, values)));
  const previous = await readCandidates();
  // Only the Products changed, so the evidence still came the way it first did.
  for (const values of rows)
    values.route ??=
      previous.find(
        (row) =>
          row.route && sameSource(row, values) && sameContent(row, values),
      )?.route ?? null;
  for (const [index, values] of rows.entries()) {
    const held = inputs[index]!.heldExtraction;
    if (held && !previous.find((row) => matches(row, values))?.purchaseId)
      values.extraction = held;
  }
  const appended = rows.filter(
    (values) => !previous.some((row) => matches(row, values)),
  );
  // Only a jointly submitted roster proves sibling orders. Include unchanged
  // rows when a correction resubmits the roster, but never retag stored facts.
  if (rows.length > 1 && appended.length) {
    for (const group of Object.values(
      groupBy(rows, (row) => row.emailId ?? ""),
    )) {
      if (
        group.length < 2 ||
        !group.every((row) => row.emailId && row.sourceKind === "mail_message")
      )
        continue;
      const ids = group.map((row) =>
        normalizeOrderKey(row.extraction.candidate?.orderId ?? ""),
      );
      if (
        ids.includes("") ||
        new Set(ids).size !== group.length ||
        new Set(group.map((row) => row.orderKey)).size !== group.length
      )
        continue;
      const roster = group
        .map((row, index) => ({ key: row.orderKey, id: ids[index]! }))
        .sort((a, b) => a.key.localeCompare(b.key));
      const digest = await sha256CanonicalJson(jsonSnapshot.parse(roster));
      for (const row of group) row.answerHash = MAIL_BATCH_PREFIX + digest;
    }
  }
  if (appended.length) {
    await repositoryQueries(db)
      .insert(sourceOrderObservation)
      .values(appended)
      .onConflictDoNothing();
  }
  const candidates = await readCandidates();
  const observations = await reconcileBrowserReviewHolds(
    db,
    rows,
    candidates,
    matches,
  );
  await appendOrderPayments(db, observations);
  return observations;
}

async function reconcileBrowserReviewHolds<
  T extends { extraction: ImportExtractionOutcome },
>(
  db: Database,
  rows: readonly T[],
  candidates: readonly (typeof sourceOrderObservation.$inferSelect)[],
  matches: (
    candidate: typeof sourceOrderObservation.$inferSelect,
    values: T,
  ) => boolean,
): Promise<(typeof sourceOrderObservation.$inferSelect)[]> {
  const observations: (typeof sourceOrderObservation.$inferSelect)[] = [];
  for (const values of rows) {
    const observation = candidates.find((row) => matches(row, values));
    if (!observation) throw new Error("Accepted extraction is missing");
    // A replay that is held holds the stored row too, and adds what this
    // reading found to a hold it has: `needs_review` is always durable.
    const incoming = values.extraction.browserReviewHold;
    if (!incoming) {
      observations.push(observation);
      continue;
    }
    const extraction = holdForReview(observation.extraction, incoming);
    if (
      isEqual(
        extraction.browserReviewHold,
        observation.extraction.browserReviewHold,
      )
    ) {
      observations.push(observation);
      continue;
    }
    await repositoryQueries(db)
      .update(sourceOrderObservation)
      .set({ extraction })
      .where(eq(sourceOrderObservation.id, observation.id));
    observations.push({ ...observation, extraction });
  }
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
      // SILENT: unreadable image bytes fall through without blocking order capture.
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
  if (observations.length === 0) return;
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
  const originalPayments = await repositoryQueries(db)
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
            AND ${sourceOrderObservation.checksum} = ${identities.col("checksum")})`);
  const plannedPayments: {
    original: (typeof observations)[number];
    evidenceIndex: number;
  }[] = [];
  const rowsToInsert = observations.flatMap((observation) =>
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
              {
                orderObservationId: observation.id,
                amountMinor: moneyToMinor(payment.amount),
                chargedAt: payment.chargedAt
                  ? new Date(payment.chargedAt)
                  : null,
                cardLastFour: payment.cardLastFour ?? null,
                tender: payment.tender ?? "unknown",
                description: payment.description ?? null,
                evidenceIndex,
              } satisfies typeof purchasePaymentEvidence.$inferInsert,
            ];
          },
        ),
  );
  if (rowsToInsert.length) {
    await repositoryQueries(db)
      .insert(purchasePaymentEvidence)
      .values(rowsToInsert)
      .onConflictDoNothing();
  }
}
