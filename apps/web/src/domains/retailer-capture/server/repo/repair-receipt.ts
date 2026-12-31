import type {
  BrowserCommandObservation,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { emailImportOutcome } from "@cubby/schemas/email-fields";
import {
  type RunId,
  parseShortcodeFor,
  sha256HexSchema,
} from "@cubby/schemas/identifiers";
import {
  emailStatus,
  mailboxClassification,
  mailboxClassificationStage,
} from "@cubby/schemas/mailbox-research";
import type { repairReceiptRequest } from "@cubby/schemas/purchase-agent-services";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { vendorOrderEvidence } from "@cubby/schemas/vendor-import-fields";
import { and, arrayOverlaps, asc, eq, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { emailLinkDecisionsForEmailSql } from "~/domains/email/server/repo/email-decision-sql";
import {
  emailMemberClassificationSql,
  failedQuoteProofSql,
  emailAcceptedEvidenceSql,
  purchaseEmailSourcesSql,
} from "~/domains/email/server/repo/email-sql";
import {
  RETAINED_MAIL_PROVIDERS,
  hydrateRetainedMailRows,
  resolveOrderMailContent,
} from "~/domains/mail/server/repo/retained-mail";
import { isMailPdf } from "~/domains/purchase-import/server/repo/gmail/attachment-original";
import { mailReadContent } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { EXCLUDED_GMAIL_LABELS } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "~/domains/purchase-import/server/repo/mail-source-identity";
import { matchingOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { senderProofVendors } from "~/domains/purchase-money/server/repo/sender-vendors";
import { householdLocalDate } from "~/lib/household-date";
import { senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  image,
  orderMailAttachment,
  purchase,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { createLogger } from "~/server/observability/log";
import { htmlWasm } from "~/server/wasm-html";

import { observedParcelOrders } from "../policy/order-finding";
import { receiptOrderDestination } from "../policy/receipt-order-page";
import { receiptText } from "../policy/receipt-text";
import type { CaptureMember } from "./grants";
import type { offeredMails } from "./order-mail";
import {
  memberOwnsPurchase,
  ownedByReceipt,
  purchaseWindow,
  type OrderRepairInput,
} from "./purchase-scope";

const log = createLogger("repair-receipt");

const noReceiptExclusion = sql`
 NOT coalesce(${arrayOverlaps(email.labelIds, [...EXCLUDED_GMAIL_LABELS])}, false)
 AND "Email"."latestOutcome" IS DISTINCT FROM ${emailImportOutcome.enum.unrelated}
 AND (${emailMemberClassificationSql()}) IS DISTINCT FROM ${mailboxClassification.enum.unrelated}
`;

const unboundReceipt = sql`
 NOT EXISTS (SELECT 1 FROM (${emailLinkDecisionsForEmailSql(sql`"Email".id`)}) link WHERE link.active)
 AND NOT EXISTS (${emailAcceptedEvidenceSql(true, "ignore")})
 AND ${noReceiptExclusion}
`;

/** Nor linked to, or kept from, a Purchase that was deleted since. */
export const freeReceipt = sql`
 ${unboundReceipt}
 -- includes-deleted: a choice made for a deleted Purchase still stands.
 AND NOT EXISTS (
   SELECT 1 FROM (${emailLinkDecisionsForEmailSql(sql`"Email".id`)}) link
   JOIN "Purchase" p ON p.id=link."purchaseId" WHERE p."deletedAt" IS NOT NULL
 )
`;

export const readableReceipt = sql`
 "Email"."contentClearedAt" IS NULL AND ${notDeleted("Email")} AND NOT ${historyHeldEmailSql()}
`;

/** The import is done with this mail, and its text is still there to read. */
export const settledReceipt = sql`
 "Email".status IN (${emailStatus.enum.completed},${emailStatus.enum.unsettled}) AND ${readableReceipt}
`;

// A failed model quote cannot undo a current source link. It cannot
// authorize navigation or establish a link to an unseen order either.
const linkedProofFailure = sql`
 "Email".status=${emailStatus.enum.completed}
 AND "Email".classification=${mailboxClassification.enum.uncertain}
 AND "Email"."classificationStage"=${mailboxClassificationStage.enum.model}
 AND ${failedQuoteProofSql(sql`"Email"."classificationReason"`)}
 AND ${noReceiptExclusion}
`;

// Current observations can name an original directly or through the capture
// table. Require a current checksum for access, but check every revision for
// conflicting assignments. Tracking matches alone are not evidence here.
const parcelReceipts = (requested: SQL, member: CaptureMember) => sql`(
 WITH observed AS MATERIALIZED (
   SELECT o."shipmentId", o."sourceCaptureId" AS "captureId"
   FROM "ShipmentObservation" o WHERE o."supersededById" IS NULL
   UNION ALL
   SELECT o."shipmentId", oc."captureId"
   FROM "ShipmentObservation" o JOIN "ShipmentObservationCapture" oc ON oc."observationId"=o.id
   WHERE o."supersededById" IS NULL
 ), candidates AS MATERIALIZED (
   SELECT DISTINCT s."purchaseId", c."emailId"
   FROM "Shipment" s JOIN observed o ON o."shipmentId"=s.id
   JOIN "ShipmentSourceCapture" c ON c.id=o."captureId"
   JOIN "Email" e ON e.id=c."emailId" AND e.checksum=c.checksum
   WHERE s."purchaseId" IN (${requested}) AND ${notDeleted("s")}
     AND e."ledgerPartyId"=${member.ledgerPartyId} AND ${notDeleted("e")}
 ), assignments AS MATERIALIZED (
   SELECT DISTINCT c."emailId", parcel."purchaseId"
   FROM "ShipmentSourceCapture" c JOIN observed o ON o."captureId"=c.id
   JOIN "Shipment" parcel ON parcel.id=o."shipmentId" AND ${notDeleted("parcel")}
   WHERE c."emailId" IN (SELECT "emailId" FROM candidates)
 )
 SELECT candidate.* FROM candidates candidate JOIN "Email" ON "Email".id=candidate."emailId"
 WHERE ${unboundReceipt} AND NOT EXISTS (
   SELECT 1 FROM assignments a
   WHERE a."emailId"=candidate."emailId" AND a."purchaseId" IS DISTINCT FROM candidate."purchaseId"
 )
)`;

export const repairReceiptSourcesSql = (
  requested: SQL,
  member: CaptureMember,
  purpose: "read" | "navigate" = "read",
) => sql` SELECT source."purchaseId",source."emailId",m.id AS "orderMailId","Email".shortcode,"Email".checksum,m."contentObjectKey","Email"."createdAt" AS "emailCreatedAt"
 FROM (${purchaseEmailSourcesSql(requested, { currentEvidenceOnly: true })}
 ${purpose === "read" ? sql`UNION ${parcelReceipts(requested, member)}` : sql``}) source
 JOIN "Email" ON "Email".id=source."emailId"
 JOIN "OrderMail" m ON m.id="Email"."orderMailId" AND m."ledgerPartyId"="Email"."ledgerPartyId" AND m."rawChecksum"="Email".checksum
 JOIN "Purchase" p ON p.id=source."purchaseId"
 WHERE "Email"."ledgerPartyId"=${member.ledgerPartyId}
 AND ("Email".classification=${mailboxClassification.enum.related}
      ${purpose === "read" ? sql`OR (${linkedProofFailure})` : sql``})
 AND ${settledReceipt}
 AND (m."vendorId" IS NULL OR m."vendorId"=p."vendorId") AND m."contentObjectKey" IS NOT NULL
`;

export async function completedRunPages(
  db: Database,
  runId: RunId,
  /** One dispatch of the Run, or every one it had. */
  generation: string | null,
) {
  return repositoryQueries(db)
    .select({
      kind: browserAgentCommand.kind,
      generation: browserAgentCommand.generation,
      runId: browserAgentCommand.runId,
      ledgerPartyId: browserAgentCommand.ledgerPartyId,
      userId: browserAgentCommand.userId,
      targetGrantId: browserAgentCommand.targetGrantId,
      id: browserAgentCommand.id,
      piTaskId: browserAgentCommand.piTaskId,
      url: browserAgentCommand.url,
      observation: browserAgentCommand.observation,
    })
    .from(browserAgentCommand)
    .where(
      and(
        eq(browserAgentCommand.runId, runId),
        generation === null
          ? undefined
          : eq(browserAgentCommand.generation, generation),
        eq(browserAgentCommand.status, "completed"),
      ),
    );
}

export async function completedObservations(
  db: Database,
  runId: RunId,
  generation: string,
) {
  return (await completedRunPages(db, runId, generation)).flatMap((row) =>
    row.observation ? [row.observation] : [],
  );
}

// Discovery and every read derive the exact pair from this generation.
// No account-wide mailbox search or lookup by a model-supplied ID alone.
export async function observedReceiptSources(
  db: Database,
  member: CaptureMember,
  target: Extract<PurchaseRepairRunInput, { targetKind: "vendor_account" }>,
  pages: readonly BrowserCommandObservation[],
  selected?: { orderId: string; emailShortcode: string },
) {
  if (!target.reconciliation) return [];

  const keys = [
    ...new Set(
      observedParcelOrders(pages, target.reconciliation)
        .map((order) => order.key)
        .filter(
          (key) => key.length <= 64 && (!selected || selected.orderId === key),
        ),
    ),
  ];
  if (!keys.length) return [];
  const rows = await repositoryQueries(db).execute<{
    shortcode: string;
    sender: string | null;
    checksum: string;
    contentObjectKey: string;
    orderId: string;
  }>(sql`
 SELECT "Email".shortcode,"Email".sender,"Email".checksum,m."contentObjectKey", k.key AS "orderId"
 FROM "Email" JOIN "OrderMail" m ON m.id="Email"."orderMailId" AND m."ledgerPartyId"="Email"."ledgerPartyId" AND m."rawChecksum"="Email".checksum
 JOIN unnest(${textArrayParam(keys)}) AS k(key) ON "Email"."orderKeys" ? k.key
 WHERE "Email"."ledgerPartyId"=${member.ledgerPartyId} AND ${notDeleted("Email")}
 AND ${selected ? sql`"Email".shortcode=${selected.emailShortcode}` : sql`true`}
 AND "Email".provider = ANY(${textArrayParam([...RETAINED_MAIL_PROVIDERS])})
 AND "Email"."classificationVersion" IS DISTINCT FROM ${HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION}
 AND "Email".classification=${mailboxClassification.enum.related} AND "Email".status=${emailStatus.enum.unsettled}
 AND "Email"."contentClearedAt" IS NULL AND NOT ${historyHeldEmailSql()}
 AND "Email"."mailKeysChecksum"="Email".checksum AND jsonb_typeof("Email"."orderKeys")='array'
 AND "Email"."orderKeys" ?| ${textArrayParam(keys)}
 AND m."contentObjectKey" IS NOT NULL AND m."hasRetainedText" AND (m."vendorId" IS NULL OR m."vendorId"=${target.vendorId})
 AND ${unboundReceipt}
 AND NOT EXISTS (
   SELECT 1 FROM ${purchase}
   WHERE ${purchase.vendorId}=${target.vendorId} AND ${notDeleted("Purchase")}
   AND ${matchingOrderIdSql(purchase.orderId, sql`k.key`)}
   AND (${purchase.vendorAccountId}=${target.vendorAccountId}
     AND ${memberOwnsPurchase(member)}
     AND ${purchaseWindow(target.reconciliation) ?? sql`true`}) IS NOT TRUE
 )
 ORDER BY k.key, "Email".shortcode`);
  const senders = await senderProofVendors(
    db,
    rows.rows.map((row) => row.sender),
  );
  const matches = [];
  for (const row of rows.rows) {
    if (senders.get(senderAddress(row.sender) ?? "")?.id !== target.vendorId)
      continue;
    matches.push({
      orderId: row.orderId,
      emailShortcode: parseShortcodeFor("email", row.shortcode),
      checksum: row.checksum,
      contentObjectKey: row.contentObjectKey,
    });
  }
  return matches;
}

export type RepairReceiptPdfTarget = {
  orderMailId: string;
  attachmentRef: string;
  expectedChecksum: string;
  expectedObjectKey: string;
};

type RepairReceiptSource = {
  emailId?: string;
  orderMailId?: string;
  checksum: string;
  contentObjectKey: string;
  receivedOn?: string;
  pdfs?: { checksum: string }[];
  pdf?: RepairReceiptPdfTarget;
};

export async function retainedOrderMailPdfs(
  db: Database,
  orderMailId: string,
): Promise<RepairReceiptPdfTarget[]> {
  const rows = await repositoryQueries(db)
    .select({
      id: orderMailAttachment.id,
      filename: orderMailAttachment.filename,
      mimeType: orderMailAttachment.mimeType,
      checksum: orderMailAttachment.checksum,
      pendingObjectKey: orderMailAttachment.pendingObjectKey,
      imageKey: image.key,
    })
    .from(orderMailAttachment)
    .leftJoin(
      image,
      and(eq(image.id, orderMailAttachment.imageId), notDeleted(image)),
    )
    .where(eq(orderMailAttachment.orderMailId, orderMailId))
    .orderBy(asc(orderMailAttachment.createdAt), asc(orderMailAttachment.id));
  return rows.flatMap((row) => {
    const objectKey = row.pendingObjectKey || row.imageKey;
    if (
      !objectKey ||
      !isMailPdf(row) ||
      !sha256HexSchema.safeParse(row.checksum).success
    )
      return [];
    return [
      {
        orderMailId,
        attachmentRef: row.id,
        expectedChecksum: row.checksum,
        expectedObjectKey: objectKey,
      },
    ];
  });
}

export async function repairReceiptSource(
  db: Database,
  member: CaptureMember,
  target: OrderRepairInput,
  request: z.output<typeof repairReceiptRequest>,
  runId: RunId,
  generation: string,
  phase: "before" | "after",
  /** The unlinked mails the Run was told of, which it may read as well. */
  offered: (purchaseId: string) => ReturnType<typeof offeredMails>,
): Promise<RepairReceiptSource> {
  const { purchaseShortcode, emailShortcode, continuation, pdfChecksum } =
    request;
  if (pdfChecksum && (!purchaseShortcode || continuation))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This receipt PDF is unavailable for the current repair.",
    );
  if (!purchaseShortcode) {
    const [match] =
      target.targetKind === "vendor_account" && request.orderId
        ? await observedReceiptSources(
            db,
            member,
            target,
            await completedObservations(db, runId, generation),
            {
              orderId: request.orderId,
              emailShortcode,
            },
          )
        : [];
    if (!match || (continuation && continuation.checksum !== match.checksum))
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "This receipt is unavailable for the current repair.",
      );
    return match;
  }
  const scope =
    target.targetKind === "vendor_account"
      ? sql`${purchase.vendorId}=${target.vendorId} AND ${purchase.vendorAccountId}=${target.vendorAccountId} AND ${purchaseWindow(target.reconciliation) ?? sql`true`}`
      : sql`${purchase.id}=${target.purchaseId}`;
  const requested = sql`SELECT ${purchase.id} AS id FROM ${purchase} WHERE ${purchase.shortcode}=${purchaseShortcode} AND ${scope} AND ${ownedByReceipt(member)} AND ${notDeleted(purchase)}`;
  // A shortcode alone never selects a blob. Recheck the current link and
  // both sides of the retained Mail pointer on every continuation.
  const [linked] = (
    await repositoryQueries(db).execute<{
      emailId: string;
      orderMailId: string;
      checksum: string;
      contentObjectKey: string;
    }>(sql`
 SELECT receipt."emailId",receipt."orderMailId",receipt.checksum,receipt."contentObjectKey"
 FROM (${repairReceiptSourcesSql(requested, member)}) receipt
 WHERE receipt.shortcode=${emailShortcode}
 `)
  ).rows;
  const row =
    linked ??
    (target.targetKind !== "vendor_account" &&
    target.purchaseShortcode === purchaseShortcode
      ? (await offered(target.purchaseId)).find(
          ({ shortcode }) => shortcode === emailShortcode,
        )
      : undefined);
  if (!row || (continuation && continuation.checksum !== row.checksum))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This receipt is unavailable for the current repair.",
    );
  if (continuation || (!pdfChecksum && phase === "before")) return row;
  const retainedPdfs = await retainedOrderMailPdfs(db, row.orderMailId);
  if (pdfChecksum) {
    const pdf = retainedPdfs.find(
      (entry) => entry.expectedChecksum === pdfChecksum,
    );
    if (!pdf)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "This receipt PDF is unavailable for the current repair.",
      );
    return { ...row, pdf };
  }
  const pdfs = [
    ...new Set(retainedPdfs.map((entry) => entry.expectedChecksum)),
  ].map((checksum) => ({ checksum }));
  const [mail] = await repositoryQueries(db)
    .select({ receivedAt: email.receivedAt })
    .from(email)
    .where(eq(email.shortcode, emailShortcode));
  const receivedOn = mail?.receivedAt && householdLocalDate(mail.receivedAt);
  return {
    ...row,
    ...(receivedOn && { receivedOn }),
    ...(pdfs.length ? { pdfs } : {}),
  };
}

// Release the Run lock for object storage. A cancellation, grant revocation
// or new dispatch during the read must take effect before returning text.
export async function readRepairReceipt(
  request: z.output<typeof repairReceiptRequest>,
  source: (
    phase: "before" | "after",
  ) => Promise<RepairReceiptSource & { dispatch: string }>,
  readPdfMarkdown: (
    pdf: RepairReceiptPdfTarget,
  ) => Promise<{ markdown: string } | null>,
) {
  const { purchaseShortcode, emailShortcode, continuation, pdfChecksum } =
    request;
  const row = await source("before");
  const content = row.pdf
    ? await readPdfMarkdown(row.pdf).then(
        (result) => ({
          snippet: null,
          bodyText: result?.markdown ?? null,
          bodyHtml: null,
        }),
        (cause: unknown) => {
          throw createAppError(
            "RUN_CONTROL_REFUSED",
            "This receipt PDF is unavailable for the current repair.",
            cause,
          );
        },
      )
    : await resolveOrderMailContent({
        contentObjectKey: row.contentObjectKey,
        headers: null,
      });
  const {
    bodyText,
    compacted,
    truncated,
    nextByteOffset,
    images,
    imagesOmitted,
  } = mailReadContent(content, {
    byteOffset: continuation?.byteOffset,
  });
  const current = await source("after");
  const pdfs = current.pdfs ?? [];
  if (
    (!bodyText && !pdfs.length && !pdfChecksum) ||
    current.dispatch !== row.dispatch ||
    current.emailId !== row.emailId ||
    current.orderMailId !== row.orderMailId ||
    current.checksum !== row.checksum ||
    current.contentObjectKey !== row.contentObjectKey ||
    current.pdf?.attachmentRef !== row.pdf?.attachmentRef ||
    current.pdf?.expectedObjectKey !== row.pdf?.expectedObjectKey
  )
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This receipt is unavailable for the current repair.",
    );
  if (pdfChecksum) {
    if (!bodyText || !row.pdf)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "This receipt PDF has no readable text.",
      );
    return {
      purchaseShortcode,
      emailShortcode,
      checksum: row.checksum,
      pdfChecksum,
      text: bodyText,
      truncated,
    };
  }
  // Keep the label and row together without exposing image URLs to repairs.
  const context = continuation
    ? []
    : images
        .map(({ alt, rowText }) => ({
          alt: alt.trim(),
          ...(rowText && { rowText }),
        }))
        .filter(({ alt, rowText }) => alt || rowText);
  return {
    ...(context.length && { images: context }),
    ...(pdfs.length && { pdfs }),
    ...(current.receivedOn && { receivedOn: current.receivedOn }),
    ...(purchaseShortcode
      ? { purchaseShortcode }
      : { orderId: request.orderId }),
    emailShortcode,
    checksum: row.checksum,
    // Continuations use byte offsets in the original read view.
    text: !bodyText
      ? ""
      : compacted || continuation || truncated
        ? bodyText
        : receiptText(bodyText, content.bodyHtml),
    truncated: truncated || imagesOmitted > 0,
    ...(nextByteOffset !== null && {
      continuation: { checksum: row.checksum, byteOffset: nextByteOffset },
    }),
  };
}

// A receipt can supply a navigation hint, never a saved locator. Bind the
// immutable original and live ownership so later checks need no blob I/O.
// Bound storage reads and refuse an incomplete set rather than picking a winner.
const maxPageReceipts = 6;
async function orderPageSources(
  db: Database,
  member: CaptureMember,
  purchaseId: string,
) {
  const requested = sql`SELECT ${purchase.id} AS id FROM ${purchase}
 WHERE ${purchase.id}=${purchaseId} AND ${memberOwnsPurchase(member)} AND ${notDeleted(purchase)}`;
  const { rows } = await repositoryQueries(db).execute<{
    emailId: string;
    checksum: string;
    contentObjectKey: string;
    sender: string | null;
    vendorId: string;
    website: string;
    orderId: string;
    accountId: string | null;
  }>(sql`SELECT DISTINCT r."emailId",r.checksum,r."contentObjectKey",e.sender,
 p."vendorId",v.website,p."orderId",p."vendorAccountId" AS "accountId"
 FROM (${repairReceiptSourcesSql(requested, member, "navigate")}) r
 JOIN "Email" e ON e.id=r."emailId"
 JOIN "Purchase" p ON p.id=r."purchaseId"
 JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")}
 WHERE v."orderEvidence"=${vendorOrderEvidence.enum.online_account} AND v.website IS NOT NULL
 AND e."mailKeysChecksum"=e.checksum AND jsonb_typeof(e."orderKeys")='array'
 AND e."orderKeys" ? p."orderId" ORDER BY r."emailId" LIMIT ${maxPageReceipts + 1}`);
  if (!rows.length || rows.length > maxPageReceipts) return [];
  const senders = await senderProofVendors(
    db,
    rows.map((row) => row.sender),
  );
  return rows.filter(
    (row) => senders.get(senderAddress(row.sender) ?? "")?.id === row.vendorId,
  );
}

type PageSources = Awaited<ReturnType<typeof orderPageSources>>;
function pageProof(rows: PageSources, url: string) {
  // Keep the existing single-receipt proof valid across deployment.
  return sha256Hex(
    JSON.stringify([
      url,
      ...rows.flatMap((row) => [
        row.emailId,
        row.checksum,
        row.contentObjectKey,
        row.vendorId,
        row.accountId,
        row.website,
        row.orderId,
      ]),
    ]),
  );
}

export async function receiptStart(
  db: Database,
  member: CaptureMember,
  purchaseId: string,
  resolveDetail: (link: URL) => Promise<URL | null>,
) {
  const rows = await orderPageSources(db, member, purchaseId);
  const first = rows[0];
  if (!first) return null;
  const receipts = await hydrateRetainedMailRows(
    rows.map(({ contentObjectKey }) => ({ contentObjectKey, headers: null })),
  ).catch((error) => {
    log.warn("Failed to read retained mail for a receipt start", { error });
    return null;
  });
  if (!receipts) return null;
  // Scan before the display budgets of mail_read, which can discard a
  // second destination. A partial set cannot establish agreement.
  const html = receipts.flatMap(({ content }) =>
    content.bodyHtml ? [htmlWasm.compact_email_html(content.bodyHtml)] : [],
  );
  if (html.some((part) => part.cue_links_omitted)) return null;
  const url = await receiptOrderDestination(
    receipts.map((r) => r.content.bodyText).join("\n"),
    html.flatMap((part) => part.links),
    first.website,
    first.orderId,
    resolveDetail,
  );
  return url ? { url, proof: await pageProof(rows, url) } : null;
}

export async function currentReceiptStart(
  db: Database,
  member: CaptureMember,
  purchaseId: string,
  start: { url: string; proof: string },
) {
  const rows = await orderPageSources(db, member, purchaseId);
  return !!rows.length && (await pageProof(rows, start.url)) === start.proof;
}
