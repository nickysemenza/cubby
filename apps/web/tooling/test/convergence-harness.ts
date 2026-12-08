import { emailProvider } from "@cubby/schemas/email-fields";
import { emailLinkDecisionsSql } from "~/server/domains/email/repo/email-decision-sql";
import {
  type ImageJobId,
  parseEntityId,
  purchaseShortcode,
  userId,
} from "@cubby/schemas/identifiers";
import type {
  TransactionImportInput,
  SourceTransactionRecordInput,
} from "@cubby/schemas/source-transaction-record";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { type ActorContext, buildActorContext } from "@cubby/schemas/context";

import {
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-processing";
import {
  commitPurchaseImportInput,
  preparePurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { and, eq, inArray, sql } from "drizzle-orm";

import { IMAGE_DESCRIPTION_FEATURE } from "~/server/ai/policy/features";
import { providerFor } from "@cubby/shared/ai/models";
import type { Database } from "~/server/db";
import { drizzleSchema as schema } from "~/server/db/drizzle-schema";
import { ingestGmailMessages } from "~/server/domains/purchase-import/service/gmail/ingest";
import {
  commitPurchaseImport,
  preparePurchaseImport,
} from "~/server/domains/purchase-import/operations/import-orders";
import { resolveMail } from "~/server/domains/purchase-import/operations/mail-tool";
import { getDb } from "~/server/db/helpers/core";
import { effectiveExpenseSpendingCategorySql } from "~/server/domains/expense/repo/expense-category-resolution";
import {
  claimImageProcessingJob,
  completeImageProcessingJob,
} from "~/server/domains/image-processing/repo/image-processing";
import { IMAGE_DESCRIPTION_PROCESSOR_REVISION } from "~/server/domains/image-processing/repo/processor-policy";
import { assignImageProcessingExecutor } from "~/server/domains/image-processing/repo/image-processing-history";
import { imageDescriptionInputFingerprint } from "~/server/domains/image-processing/repo/processor-policy";

import type { CreatableEntity, EntityOverrides } from "../factories/build";
import { inventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import { emailLinkState } from "@cubby/schemas/email-fields";
import { sqlEnumConstant } from "~/server/db/sql-enum";

const explicitOwnership = sqlEnumConstant(
  inventoryOwnershipMode,
  inventoryOwnershipMode.enum.explicit,
);
const linkedEmail = sqlEnumConstant(emailLinkState, emailLinkState.enum.linked);

/**
 * The evidence-convergence scenario shared by its three drivers: the
 * PostgreSQL integration test (server writers called directly), the Playwright
 * spec (the same writers behind browser routes), and the native Mac import
 * journey. Each driver keeps only its transport glue; the synthetic world, the
 * Gmail/retailer/statement evidence, the image-description job completion and
 * the convergence projection live here.
 *
 * Only account, vendor, location and category prerequisites are fixtures.
 * Every economic record and observation enters through an import writer.
 */

/** Creates one fixture entity from a factory-built input; the transport differs per driver. */
export type CreateConvergenceFixture = <E extends CreatableEntity>(
  entity: E,
  overrides: EntityOverrides<E>,
) => Promise<{ id: string }>;

export interface ConvergenceNames {
  token: string;
  name: string;
  productName: string;
  orderId: string;
  host: string;
  sender: string;
  messageId: string;
  /** The statement account descriptor normalized statement rows name. */
  statementAccount: string;
  retailerHtml: string;
  retailerCandidate: RetailerCandidate;
  sourceTransactionRecord: Pick<
    SourceTransactionRecordInput,
    | "accountDescriptor"
    | "statementDate"
    | "providerAmount"
    | "merchant"
    | "rawDescription"
    | "sourceCategory"
    | "providerStatus"
    | "providerTransactionId"
    | "providerAccountId"
    | "providerData"
    | "rowPosition"
  > & { source: TransactionImportInput["source"] };
}

interface RetailerCandidate {
  orderId: string;
  orderedAt: string;
  merchant: string;
  currency: string;
  printedGrandTotal: number;
  lines: Array<{
    title: string;
    amount: number;
    lineKind: string;
    identifiers: { sku: string };
  }>;
  payments: never[];
  allShipmentsDelivered: boolean;
}

export function convergenceNames(token: string): ConvergenceNames {
  const name = `Synthetic evidence ${token}`;
  const productName = `${name} crew shirt`;
  const orderId = `SYN-ORDER-${token}`;
  const host = `shop-${token.toLowerCase()}.example.test`;
  return {
    token,
    name,
    productName,
    orderId,
    host,
    sender: `orders@${host}`,
    messageId: `synthetic-message-${token}`,
    statementAccount: `${name} Visa`,
    retailerHtml: `<main><h1>${orderId}</h1><p data-total="42.50">USD 42.50</p><p data-item="${productName}" data-sku="SYN-SKU-${token}">${productName}</p></main>`,
    retailerCandidate: {
      orderId,
      orderedAt: "2026-09-10T12:00:00.000Z",
      merchant: name,
      currency: "USD",
      printedGrandTotal: 42.5,
      lines: [
        {
          title: productName,
          amount: 42.5,
          lineKind: "principal",
          identifiers: { sku: `SYN-SKU-${token}` },
        },
      ],
      payments: [],
      allShipmentsDelivered: true,
    },
    sourceTransactionRecord: {
      source: "monarch",
      accountDescriptor: `${name} Visa`,
      statementDate: "2026-09-12",
      providerAmount: -42.5,
      merchant: name,
      rawDescription: `SYNTHETIC ORDER ${token}`,
      sourceCategory: "Clothing",
      providerStatus: "posted",
      providerTransactionId: `${token}-posted`,
      providerAccountId: `${token}-card`,
      providerData: {
        transaction: { id: `${token}-posted`, account_id: `${token}-card` },
        account: { id: `${token}-card` },
      },
      rowPosition: 1,
    },
  };
}

/** Vendor, retailer account, card, drawer and category prerequisites. */
export async function createConvergenceFixtures(
  create: CreateConvergenceFixture,
  memberShortcode: string,
  names: ConvergenceNames,
) {
  const { name, host, sender } = names;
  const vendor = await create("vendor", {
    name,
    website: `https://${host}`,
    browserDomains: [host],
    orderEmailSenders: [sender],
    orderEvidence: "online_account",
  });
  const account = await create("vendorAccount", {
    vendorId: vendor.id,
    ledgerPartyId: memberShortcode,
  });
  const card = await create("financialAccount", {
    name: `${name} card`,
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: memberShortcode,
    sourceAliases: [
      {
        source: "monarch",
        alias: names.statementAccount,
        externalAccountId: null,
      },
    ],
  });
  const location = await create("location", {
    name: `${name} drawer`,
    type: "drawer",
  });
  const category = await create("spendingCategory", {
    name: `${name} clothing`,
    itemizationExpectation: "required",
    productExpectation: "required",
  });
  const productCategory = await create("productCategory", {
    name: `${name} apparel`,
    spendingCategoryMode: "mapped",
    spendingCategoryId: category.id,
  });
  return { vendor, account, card, location, category, productCategory };
}

/**
 * Acquire the original through production ingestion. The returned linker
 * resolves it after the other sources arrive, through the same public
 * `purchase_import.mail_resolve` disposition a Mail import or Burn-down caller writes, rather
 * than a member link or invented itemization.
 */
export async function ingestGmailEvidence(
  db: Database,
  ledgerPartyId: string,
  names: ConvergenceNames,
  transport?: {
    client: Parameters<typeof ingestGmailMessages>[1];
    mailboxId: string;
  },
) {
  const { token, orderId, sender, messageId } = names;
  const message = {
    id: messageId,
    threadId: `synthetic-thread-${token}`,
    historyId: "1",
    internalDate: String(Date.parse("2026-09-10T12:30:00Z")),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: sender },
        { name: "Subject", value: `Order ${orderId}` },
      ],
      body: {
        data: Buffer.from(`Order ${orderId} placed. Total USD 42.50.`).toString(
          "base64url",
        ),
      },
    },
  };
  // A provider that serves exactly this message, through the real ingestion.
  const { orderMailIds } = await ingestGmailMessages(
    db,
    transport?.client ?? {
      getProfile: async () => ({ historyId: "1" }),
      listMessages: async () => ({ messages: [{ id: messageId }] }),
      getMessage: async () => message,
      listHistory: async () => ({ historyId: "1" }),
      getAttachment: async () => ({}),
    },
    {
      ledgerPartyId,
      mailboxId: transport?.mailboxId ?? `synthetic-mailbox-${token}`,
      messageIds: [messageId],
      triage: async () => "related",
    },
  );
  const [member] = await getDb(db)
    .select({ userId: schema.ledgerParty.userId })
    .from(schema.ledgerParty)
    .where(
      eq(schema.ledgerParty.id, parseEntityId("ledgerParty", ledgerPartyId)),
    );
  const [retained] = orderMailIds.length
    ? await readRetainedMail(db, {
        ledgerPartyIds: [parseEntityId("ledgerParty", ledgerPartyId)],
        orderMailIds,
      })
    : [];
  if (!member?.userId || orderMailIds.length !== 1 || !retained)
    throw new Error("Synthetic retained mail or owning member missing");
  const actor = buildActorContext(userId.parse(member.userId), "mcp");
  return async (purchaseRef: string) => {
    await resolveMail(
      db,
      {
        ...retained,
        checksum: retained.rawChecksum,
        disposition: {
          kind: "linked",
          purchaseIds: [purchaseShortcode.parse(purchaseRef)],
          event: "confirmation",
        },
      },
      actor,
    );
  };
}

export interface BrowserOrderImport {
  /** An agent's private Run id; a member caller omits it and prepare opens the Run. */
  runId?: string;
  actor: ActorContext;
  /** The order's Vendor shortcode; an agent's Run may supply its own instead. */
  vendorId?: string;
  /** Operation ids: `prepare`, `commit`, `order`, `line`, `item`. */
  ids: {
    prepare: string;
    commit: string;
    order: string;
    line: string;
    item: string;
  };
  externalKey: string;
  checksum: string;
  extractionRevision: string;
  candidate: unknown;
  /** The booked aggregate Purchase this receipt replaces, when the statement arrived first. */
  targetPurchaseId?: string;
  /** Runs between prepare and commit; returns the reviewed Product shortcode, if one exists. */
  resolveProduct: () => Promise<string | undefined>;
}

/** Prepare then commit one caller-read retailer order through the production writers. */
export async function importBrowserOrder(
  db: Database,
  input: BrowserOrderImport,
) {
  const { ids } = input;
  const prepared = await preparePurchaseImport(
    db,
    preparePurchaseImportInput.parse({
      _runExecution: {
        runId: input.runId,
        operationId: ids.prepare,
        itemOperationIds: [ids.item],
      },
      orders: [
        {
          vendorId: input.vendorId,
          targetPurchaseId: input.targetPurchaseId,
          stableOrderId: ids.order,
          itemOperationId: ids.item,
          source: {
            kind: "vendor_export",
            externalKey: input.externalKey,
            checksum: input.checksum,
          },
          evidenceChecksum: input.checksum,
          extractionRevision: input.extractionRevision,
          extraction: { status: "ready", candidate: input.candidate },
          lineIds: [ids.line],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    }),
    input.actor,
  );
  const productId = await input.resolveProduct();
  return commitPurchaseImport(
    db,
    commitPurchaseImportInput.parse({
      _runExecution: input.runId
        ? { runId: input.runId, operationId: ids.commit }
        : { run: prepared.runId, operationId: ids.commit },
      prepareOperationId: ids.prepare,
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: ids.order,
          stableLineId: ids.line,
          resolution: productId
            ? { kind: "existing", productId }
            : { kind: "new" },
        },
      ],
    }),
    input.actor,
  );
}

/** The ids a synthetic retailer order uses, keyed by the scenario token. */
export function syntheticOrderIds(token: string): BrowserOrderImport["ids"] {
  return {
    prepare: `prepare:${token}`,
    commit: `commit:${token}`,
    order: `order:${token}`,
    line: `line:${token}`,
    item: `item:${token}`,
  };
}

export const sha256Hex = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

/** The cloud `describe_image` jobs finalize queued for these images. */
export function listDescribeImageJobs(
  db: Database,
  imageIds: readonly (typeof schema.imageProcessingJob.$inferSelect)["imageId"][],
) {
  return getDb(db)
    .select()
    .from(schema.imageProcessingJob)
    .where(
      and(
        inArray(schema.imageProcessingJob.imageId, imageIds),
        eq(schema.imageProcessingJob.kind, "describe_image"),
        eq(
          schema.imageProcessingJob.processorRevision,
          IMAGE_DESCRIPTION_PROCESSOR_REVISION,
        ),
      ),
    );
}

/**
 * Complete queued `describe_image` jobs with a supplied model response. Only
 * the external model response is synthetic: the lease, executor and completion
 * fences use the real processing writers. `onRefused` lets a driver attach its
 * own diagnostic to the thrown lease error.
 */
export async function completeDescribeImageJobs(
  db: Database,
  jobs: Array<{ id: ImageJobId }>,
  description: string,
  onRefused?: (jobId: string) => Promise<string>,
) {
  for (const job of jobs) {
    const claimed = await claimImageProcessingJob(db, {
      jobId: job.id,
      kinds: ["describe_image"],
      leaseMs: 60_000,
    });
    if (!claimed) {
      const detail = onRefused ? `: ${await onRefused(job.id)}` : "";
      throw new Error(`Synthetic description lease refused${detail}`);
    }
    const provider = providerFor(IMAGE_DESCRIPTION_FEATURE.model);
    const assigned = await assignImageProcessingExecutor(db, {
      jobId: claimed.id,
      attemptId: claimed.attemptId,
      executor: {
        kind: "cloud",
        deviceId: null,
        name: provider,
        platform: "cloud",
        appVersion: null,
        osVersion: null,
      },
    });
    if (!assigned) throw new Error("Synthetic description executor refused");
    const completion = await completeImageProcessingJob(db, {
      result: {
        jobId: claimed.id,
        attemptId: claimed.attemptId,
        completedAt: new Date().toISOString(),
        outcome: {
          kind: "describe_image",
          status: "completed",
          description: {
            description,
            claims: [],
            cutoutEligibility: "ineligible",
          },
          runtime: {
            platform: "cloud",
            model: IMAGE_DESCRIPTION_FEATURE.model,
          },
        },
      },
      cloudAnalysis: {
        provider,
        model: IMAGE_DESCRIPTION_FEATURE.model,
        promptRevision: IMAGE_DESCRIPTION_PROMPT_REVISION,
        resultSchemaRevision: IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
        inputFingerprint: imageDescriptionInputFingerprint({
          sourceContentHash: claimed.sourceContentHash,
          contentType: claimed.originalContentType,
          provider,
          model: IMAGE_DESCRIPTION_FEATURE.model,
        }),
      },
      runtime: {
        provider,
        model: IMAGE_DESCRIPTION_FEATURE.model,
        feature: "image-description",
      },
    });
    if (!completion.adopted)
      throw new Error("Synthetic description completion was not adopted");
  }
}

/** Why a describe job refused its lease: state, due time, source-hash match. */
export async function describeJobDiagnostic(db: Database, jobId: string) {
  const diagnostic = await getDb(db).execute(
    sql`
    SELECT j.state, j.attempts, j."nextAttemptAt" <= now() AS "due",
      j."nextAttemptAt", now() AS "databaseNow", j."lastError",
      j."attemptId" IS NOT NULL AS "hasAttempt",
      i.status AS "imageStatus", i."deletedAt" IS NOT NULL AS "imageDeleted",
      i.sha256 = j."sourceContentHash" AS "sourceMatches",
      s.metadata AS settings
    FROM "ImageProcessingJob" j JOIN "Image" i ON i.id = j."imageId"
    LEFT JOIN "AppSettings" s ON s.id = '00000000-0000-4000-8000-000000000071'
    WHERE j.id = ${jobId}
  `,
    "objects",
  );
  return JSON.stringify(diagnostic);
}

export interface ConvergenceScope {
  vendorId: string;
  cardId: string;
  memberId: string;
  categoryShortcode: string;
}

/** The database-side counts every arrival order must converge on. */
export async function convergenceProjection(
  db: Database,
  names: ConvergenceNames,
  scope: ConvergenceScope,
) {
  const { productName, orderId, messageId, statementAccount } = names;
  const { vendorId, cardId, memberId, categoryShortcode } = scope;
  const { rows } = await getDb(db).execute<{
    purchases: number;
    products: number;
    expenses: number;
    productLines: number;
    settledPurchases: number;
    categorizedExpenses: number;
    spend: number | null;
    settlement: number | null;
    inventory: number;
    ownedQuantity: number | null;
    observations: number;
    matchedObservations: number;
    mail: number;
    linkedMail: number;
  }>(sql`
    SELECT
      (SELECT count(*)::int FROM "Purchase" WHERE "vendorId" = ${vendorId} AND "orderId" = ${orderId} AND "deletedAt" IS NULL) AS purchases,
      (SELECT count(*)::int FROM "Product" WHERE name = ${productName} AND "deletedAt" IS NULL) AS products,
      (SELECT count(*)::int FROM "Expense" e JOIN "Purchase" p ON p.id = e."purchaseId" WHERE p."vendorId" = ${vendorId} AND e."deletedAt" IS NULL AND p."deletedAt" IS NULL) AS expenses,
      (SELECT count(*)::int FROM "Expense" e JOIN "Purchase" p ON p.id = e."purchaseId" JOIN "Product" product ON product.id = e."productId" WHERE p."vendorId" = ${vendorId} AND e."deletedAt" IS NULL AND p."deletedAt" IS NULL AND product.name = ${productName} AND product."deletedAt" IS NULL) AS "productLines",
      (SELECT count(*)::int FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" t ON t.id = a."transactionId" JOIN "Purchase" p ON p.id = a."purchaseId" WHERE t."accountId" = ${cardId} AND a."deletedAt" IS NULL AND t."deletedAt" IS NULL AND p."vendorId" = ${vendorId} AND p."orderId" = ${orderId} AND p."deletedAt" IS NULL) AS "settledPurchases",
      (SELECT count(*)::int FROM "Expense" e JOIN "Purchase" p ON p.id = e."purchaseId" JOIN "SpendingCategory" c ON c.id = ${effectiveExpenseSpendingCategorySql("e")} WHERE p."vendorId" = ${vendorId} AND e."deletedAt" IS NULL AND p."deletedAt" IS NULL AND c.shortcode = ${categoryShortcode} AND c."deletedAt" IS NULL) AS "categorizedExpenses",
      (SELECT sum(e."costMinor")::int FROM "Expense" e JOIN "Purchase" p ON p.id = e."purchaseId" WHERE p."vendorId" = ${vendorId} AND e."deletedAt" IS NULL AND p."deletedAt" IS NULL) AS spend,
      (SELECT count(*)::int FROM "FinancialTransaction" WHERE "accountId" = ${cardId} AND "deletedAt" IS NULL) AS transactions,
      (SELECT sum(a."amountMinor")::int FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" t ON t.id = a."transactionId" WHERE t."accountId" = ${cardId} AND a."deletedAt" IS NULL AND t."deletedAt" IS NULL) AS settlement,
      (SELECT count(*)::int FROM "InventoryEntry" i JOIN "Product" p ON p.id = i."productId" WHERE p.name = ${productName} AND i."deletedAt" IS NULL AND p."deletedAt" IS NULL) AS inventory,
      (SELECT sum(i."amountValue")::int FROM "InventoryEntry" i JOIN "Product" p ON p.id = i."productId" WHERE p.name = ${productName} AND i."deletedAt" IS NULL AND p."deletedAt" IS NULL AND i."ownershipMode" = ${explicitOwnership} AND i."ownerLedgerPartyId" = ${memberId}) AS "ownedQuantity",
      (SELECT count(*)::int FROM "SourceTransactionRecord" WHERE "accountDescriptor" = ${statementAccount} AND "deletedAt" IS NULL) AS observations,
      (SELECT count(*)::int FROM "SourceTransactionRecord" s JOIN "SourceTransactionRecord" owner ON owner.id = s."eventId" AND owner."retiredAt" IS NULL JOIN "FinancialTransaction" t ON t.id = owner."acceptedTransactionId" AND t."deletedAt" IS NULL WHERE s."accountDescriptor" = ${statementAccount} AND s."deletedAt" IS NULL) AS "matchedObservations",
      (SELECT count(*)::int FROM "OrderMail" m JOIN "Email" email ON email."orderMailId" = m.id AND email."ledgerPartyId" = m."ledgerPartyId" WHERE email."messageId" = ${messageId} AND email."ledgerPartyId" = ${memberId} AND email.provider = ${emailProvider.enum.gmail} AND email."deletedAt" IS NULL) AS mail,
      (SELECT count(*)::int FROM ${emailLinkDecisionsSql} d JOIN "OrderMailEvent" e ON e.id = d."eventId" JOIN "OrderMail" m ON m.id = e."orderMailId" JOIN "Email" email ON email."orderMailId" = m.id AND email."ledgerPartyId" = m."ledgerPartyId" WHERE email."messageId" = ${messageId} AND email."ledgerPartyId" = ${memberId} AND email.provider = ${emailProvider.enum.gmail} AND email."deletedAt" IS NULL AND e."supersededAt" IS NULL AND d.decision = ${linkedEmail} AND d.active) AS "linkedMail"
  `);
  return rows[0];
}

/** The Product-page #images/#labels rows for one Product. */
export async function productPhotos(db: Database, productShortcode: string) {
  const { rows } = await getDb(db).execute<{
    filename: string;
    purpose: string | null;
  }>(sql`
    SELECT i.filename, a.purpose
    FROM "EntityAttachment" a
    JOIN "Image" i ON i.id = a."imageId" AND i."deletedAt" IS NULL
    JOIN "Product" p ON p.id = a."entityId"
    WHERE p.shortcode = ${productShortcode} AND a."deletedAt" IS NULL
    ORDER BY i.filename
  `);
  return rows;
}

/** The synthetic wardrobe photo pair a scenario uploads, with transport-neutral metadata. */
export function wardrobePhotos(token: string) {
  return (["shirt", "label"] as const).map((kind, index) => {
    const bytes = readFileSync(
      fileURLToPath(
        new URL(
          `../../tests/e2e/fixtures/synthetic-wardrobe-${kind}.png`,
          import.meta.url,
        ),
      ),
    );
    return {
      bytes,
      clientId: `${token}-${kind}`,
      filename: `${token}-${kind}.png`,
      contentType: "image/png" as const,
      size: bytes.length,
      width: 640,
      height: 640,
      sha256: sha256Hex(bytes),
      position: index,
    };
  });
}

/** Group proposal for the shirt+label photos, shared by the REST and writer drivers. */
export function shirtGroup(
  names: ConvergenceNames,
  images: Array<{ imageId: string }>,
  productCode: string | undefined,
  owner: { locationId: string; categoryId: string; ownerPartyId: string },
) {
  return {
    groupKey: "shirt",
    review: {
      observedName: names.productName,
      unresolvedReason: null,
      stockIntent: "receive" as const,
    },
    images: images.map((entry, index) => ({
      id: entry.imageId,
      purpose: index ? ("label" as const) : ("item" as const),
    })),
    product: productCode
      ? { kind: "existing" as const, existingId: productCode }
      : {
          kind: "create" as const,
          create: {
            name: names.productName,
            brandId: null,
            categoryId: owner.categoryId,
          },
        },
    inventory: {
      locationId: owner.locationId,
      quantity: 1,
      ownershipMode: "explicit" as const,
      ownerPartyId: owner.ownerPartyId,
    },
    evidence:
      "Synthetic own-item and label photos; identity explicitly reviewed.",
  };
}
