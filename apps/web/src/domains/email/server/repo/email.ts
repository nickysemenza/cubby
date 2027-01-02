import type { ActorContext } from "@cubby/schemas/context";
import {
  emailFiltersSchema,
  mailCoverageStage,
  type EmailFilters,
} from "@cubby/schemas/email";
import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { emailRawOut as rawEmailOut } from "@cubby/schemas/entity-contracts/email";
import {
  parseEntityId,
  type PurchaseId,
  userId,
} from "@cubby/schemas/identifiers";
import {
  mailboxClassification,
  mailboxClassificationStage,
  relevanceLabel,
} from "@cubby/schemas/mailbox-research";
import { oneOrManyValues } from "@cubby/schemas/pagination";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  gte,
  lt,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";

import { emailFinancialAssociationsForEmailSql } from "~/domains/email/server/repo/email-decision-sql";
import { emailReviewsReadForEmails } from "~/domains/email/server/repo/email-decision-sql";
import { readEmailFinancialAssociations } from "~/domains/email/server/repo/email-financial-associations";
import { readEmailPurchaseAssociations } from "~/domains/email/server/repo/email-purchase-associations";
import {
  emailInScopeFilterSql,
  cachedEmailLinkedSql,
  emailLinkRankSql,
  emailLinkStateSql,
  readCachedEmailPurchaseLinks,
  strongestLinkState,
  type EmailPurchaseScope,
} from "~/domains/email/server/repo/email-purchase-links";
import {
  emailLinkedSql,
  emailPendingRelevanceSql,
  emailReviewConflictSql,
} from "~/domains/email/server/repo/email-sql";
import { importOrderEmailAccountRowsSql } from "~/domains/email/server/repo/import-order-email-sql";
import {
  emailImportOutcomeSql,
  parseEmailImportOutcomeDetail,
} from "~/domains/email/server/repo/import-outcome";
import { vendorSearchTerms } from "~/domains/purchase-import/server/repo/gmail/vendor-identity";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { loadShopOrdersByEmailIds } from "~/domains/shop/server/repo/shop-order-emails";
import {
  emailRepositoryReadSchema,
  emailSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.email.gen";
import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import { senderAddress, distinctSenderDomain } from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { historyHeldEmailSql } from "~/server/db/computed/mail-history";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { requestedRows } from "~/server/db/helpers/requested";
import {
  expense,
  ledgerParty,
  purchase,
  email as emailTable,
  shipmentSourceCapture,
  vendorAccount,
  vendor,
  orderMail,
} from "~/server/db/schema";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { parseInput } from "~/server/errors/parse-input";
import { listPrepare } from "~/server/generic/list/repo/field-compiler";
import { listScaffold } from "~/server/generic/list/repo/list";
import { type ListReadOptions } from "~/server/generic/list/repo/list-projection";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

type EmailRow = typeof emailTable.$inferSelect;

/**
 * Member-owned navigation derives from evidence; thread context never binds a
 * Purchase. The Purchases' lines and other mail are declared derived
 * relations (`email.expenses`, `email.products`, `email.samePurchaseEmails`).
 */
export async function readEmailAssociationsForOwnedEmail(
  db: Database | DrizzleTransaction,
  selectedEmail: EmailRow,
  actor: ActorContext,
) {
  const client = unwrapDb(db);
  const owned = and(
    eq(ledgerParty.id, emailTable.ledgerPartyId),
    eq(ledgerParty.userId, actor.userId),
    notDeleted(ledgerParty),
  );
  const purchases = await readEmailPurchaseAssociations(
    db,
    parseEntityId("email", selectedEmail.id),
  );
  const emailFields = {
    shortcode: emailTable.shortcode,
    subject: emailTable.subject,
    sender: emailTable.sender,
    receivedAt: emailTable.receivedAt,
  };
  const otherOwnedEmails = and(
    notDeleted(emailTable),
    ne(emailTable.id, selectedEmail.id),
  );
  const threadEmails = selectedEmail.threadId
    ? await client
        .select(emailFields)
        .from(emailTable)
        .innerJoin(ledgerParty, owned)
        .where(
          and(
            otherOwnedEmails,
            eq(emailTable.ledgerPartyId, selectedEmail.ledgerPartyId),
            eq(emailTable.provider, selectedEmail.provider),
            eq(emailTable.mailboxId, selectedEmail.mailboxId),
            eq(emailTable.threadId, selectedEmail.threadId),
          ),
        )
        .orderBy(desc(emailTable.receivedAt), emailTable.id)
    : [];
  return {
    financialAssociations: await readEmailFinancialAssociations(
      db,
      parseEntityId("email", selectedEmail.id),
    ),
    purchases,
    threadEmails,
  };
}

export async function readEmailAssociations(
  db: Database | DrizzleTransaction,
  code: string,
  actor: ActorContext,
) {
  const client = unwrapDb(db);
  const id = await resolveOrThrow(db, "email", code);
  const owned = and(
    eq(ledgerParty.id, emailTable.ledgerPartyId),
    eq(ledgerParty.userId, actor.userId),
    notDeleted(ledgerParty),
  );
  const [selected] = await client
    .select({ email: emailTable })
    .from(emailTable)
    .innerJoin(ledgerParty, owned)
    .where(and(eq(emailTable.id, id), notDeleted(emailTable)))
    .limit(1);
  if (!selected) throw new Error("Email was not found for this member.");
  return readEmailAssociationsForOwnedEmail(db, selected.email, actor);
}

/** An accepted Purchase source or accepted link names this Email. */
export async function isEmailLinked(
  db: Database | DrizzleTransaction,
  emailId: string,
): Promise<boolean> {
  const [record] = await unwrapDb(db)
    .select({ linked: emailLinkedSql() })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.id, parseEntityId("email", emailId)),
        notDeleted(emailTable),
      ),
    );
  return record?.linked ?? false;
}

/** Accepted order, lifecycle, financial or shipment evidence protects its original. */
export const emailAcceptedAssociationSql = () =>
  sql<boolean>`(${emailLinkedSql()} OR EXISTS (
      SELECT 1 FROM ${emailFinancialAssociationsForEmailSql(sql`"Email"."id"`)} reviewed_financial_evidence
    ) OR "Email"."id" IN (
      SELECT "emailId" FROM ${shipmentSourceCapture} WHERE "emailId" IS NOT NULL
    ))`;

export async function hasAcceptedEmailAssociation(
  db: Database | DrizzleTransaction,
  input: {
    ledgerPartyId: string;
    mailboxId: string;
    messageId: string;
    provider?: string;
  },
): Promise<boolean> {
  // Literal qualification preserves the outer correlation in a single-table projection.
  const [record] = await unwrapDb(db)
    .select({
      linked: emailAcceptedAssociationSql(),
    })
    .from(emailTable)
    .where(
      and(
        sql`${emailTable.ledgerPartyId} = ${input.ledgerPartyId}::uuid`,
        eq(emailTable.provider, input.provider ?? "gmail"),
        eq(emailTable.mailboxId, input.mailboxId),
        eq(emailTable.messageId, input.messageId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  return record?.linked ?? false;
}

// Link order is relative to the list's scope filter, so it reads the scope
// the request resolves.
const emailScope = listPrepare(async (db, filters) => {
  const parsed = parseInput(emailScopeFilters, filters);
  return {
    ...(await resolveEmailScope(db, parsed)),
    fixedLinkState: oneOrManyValues(parsed.linkState)?.length === 1,
  };
});
const emailScopeFilters = emailFiltersSchema.pick({
  purchaseId: true,
  vendorId: true,
  vendorAccountId: true,
  productId: true,
  expenseId: true,
  samePurchaseEmailId: true,
  linkState: true,
});

// One scope record across the three filters (`resolveEmailScope`), so each
// filter that names it applies the same condition.
const inScope = emailScope.predicate(({ scope }) =>
  scope ? emailInScopeFilterSql(scope) : undefined,
);

/** Each in-scope Email beside the Product, Expense or Email that scoped it. */
const scopeSubjectsRows = emailScope.rows(({ scope, subject }) =>
  scope?.kind === "purchases" && subject
    ? sql`SELECT "Email".id AS "owner",
        ${subject.entity === "product" ? subject.id : null}::uuid AS "product",
        ${subject.entity === "expense" ? subject.id : null}::uuid AS "expense",
        ${subject.entity === "email" ? subject.id : null}::uuid AS "email"
      FROM "Email" WHERE ${notDeleted("Email")} AND ${emailInScopeFilterSql(scope)}`
    : sql`SELECT NULL::uuid AS "owner", NULL::uuid AS "product", NULL::uuid AS "expense", NULL::uuid AS "email" WHERE false`,
);

type EmailScopeFilters = Pick<
  EmailFilters,
  | "purchaseId"
  | "vendorId"
  | "vendorAccountId"
  | "productId"
  | "expenseId"
  | "samePurchaseEmailId"
>;

/** The live Purchases on a Product's or Expense's live lines. */
const linePurchaseIds = async (
  db: Database | DrizzleTransaction,
  line: SQL,
): Promise<PurchaseId[]> => {
  const rows = await unwrapDb(db)
    .selectDistinct({ id: purchase.id })
    .from(expense)
    .innerJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .where(and(line, notDeleted(expense)));
  return rows.map((row) => parseEntityId("purchase", row.id));
};

/**
 * The record an Emails section is scoped to, resolved from the list's
 * Purchase, Vendor, Vendor account, Product, Expense or same-Purchase Email
 * filter. A declared exception to any-of: `linkState` is relative to one
 * scope record, so exactly one value across them is accepted (a scalar reads
 * as a one-element list).
 */
async function resolveEmailScope(
  db: Database | DrizzleTransaction,
  filters: EmailScopeFilters,
): Promise<{
  scope: EmailPurchaseScope | null;
  subject: { entity: "product" | "expense" | "email"; id: string } | null;
}> {
  const scope = (value: EmailPurchaseScope) => ({
    scope: value,
    subject: null,
  });
  const purchaseIds = oneOrManyValues(filters.purchaseId) ?? [];
  const vendorIds = oneOrManyValues(filters.vendorId) ?? [];
  const vendorAccountIds = oneOrManyValues(filters.vendorAccountId) ?? [];
  const productIds = oneOrManyValues(filters.productId) ?? [];
  const expenseIds = oneOrManyValues(filters.expenseId) ?? [];
  const emailIds = oneOrManyValues(filters.samePurchaseEmailId) ?? [];
  if (
    purchaseIds.length +
      vendorIds.length +
      vendorAccountIds.length +
      productIds.length +
      expenseIds.length +
      emailIds.length >
    1
  )
    throw new Error(
      "Scope an Email list by one value of purchaseId, vendorId, vendorAccountId, productId, expenseId or samePurchaseEmailId.",
    );
  const [purchaseId] = purchaseIds;
  if (purchaseId)
    return scope({
      kind: "purchase",
      purchaseId: await resolveOrThrow(db, "purchase", purchaseId),
    });
  const [vendorId] = vendorIds;
  if (vendorId)
    return scope({
      kind: "vendor",
      vendorId: await resolveOrThrow(db, "vendor", vendorId),
    });
  const [productId] = productIds;
  if (productId) {
    const id = await resolveOrThrow(db, "product", productId);
    return {
      scope: {
        kind: "purchases",
        purchaseIds: await linePurchaseIds(db, eq(expense.productId, id)),
        excludeEmailId: null,
      },
      subject: { entity: "product", id },
    };
  }
  const [expenseId] = expenseIds;
  if (expenseId) {
    const id = await resolveOrThrow(db, "expense", expenseId);
    return {
      scope: {
        kind: "purchases",
        purchaseIds: await linePurchaseIds(db, eq(expense.id, id)),
        excludeEmailId: null,
      },
      subject: { entity: "expense", id },
    };
  }
  const [emailId] = emailIds;
  if (emailId) {
    const id = await resolveOrThrow(db, "email", emailId);
    const purchases = await readEmailPurchaseAssociations(db, id);
    return {
      scope: {
        kind: "purchases",
        purchaseIds: purchases
          .filter((row) => !row.purchaseDeleted)
          .map((row) => parseEntityId("purchase", row.id)),
        excludeEmailId: id,
      },
      subject: { entity: "email", id },
    };
  }
  const [vendorAccountId] = vendorAccountIds;
  if (!vendorAccountId) return { scope: null, subject: null };
  const accountId = await resolveOrThrow(db, "vendorAccount", vendorAccountId);
  const [account] = await unwrapDb(db)
    .select({
      vendorId: vendorAccount.vendorId,
      ownerId: vendorAccount.ledgerPartyId,
    })
    .from(vendorAccount)
    .where(eq(vendorAccount.id, accountId))
    .limit(1);
  if (!account) throw new Error(`${vendorAccountId} does not exist.`);
  return scope({ kind: "vendorAccount", ...account });
}

const emailRead: ListReadOptions<EmailRow> = {
  media: true,
  // includes-deleted: immutable mail metadata retains its original owner and Run.
  references: {
    ledgerPartyId: { kind: "lookup", missing: "error", includeDeleted: true },
    runId: { kind: "lookup", missing: "null", includeDeleted: true },
  },
  bindings: (bind) => {
    const facts = bind.batch(async ({ db, rows, context }) => {
      // The actor reads `ownedByViewer`; a read without one owns nothing. An
      // unscoped read loads no `emailScope` and links across every Purchase.
      const viewer = context.actor ?? null;
      const scope = context.has(emailScope)
        ? context.get(emailScope).scope
        : null;
      // includes-deleted: immutable mail metadata keeps naming its owner and Run.
      const [associations, reviews, purchaseLinks, owners] = await Promise.all([
        rows.length === 0
          ? []
          : unwrapDb(db)
              .select({
                id: emailTable.id,
                reviewConflict: emailReviewConflictSql(),
              })
              .from(emailTable)
              .where(
                and(
                  inArray(
                    emailTable.id,
                    rows.map((row) => row.id),
                  ),
                  notDeleted(emailTable),
                ),
              ),
        rows.length === 0
          ? []
          : (() => {
              const pageReviews = emailReviewsReadForEmails(
                uuidArrayParam(rows.map((row) => row.id)),
              );
              return unwrapDb(db)
                .select({
                  emailId: emailTable.id,
                  classification: pageReviews.classification,
                  reason: pageReviews.reason,
                })
                .from(emailTable)
                .innerJoin(
                  ledgerParty,
                  eq(ledgerParty.id, emailTable.ledgerPartyId),
                )
                .innerJoin(
                  pageReviews,
                  and(
                    eq(pageReviews.emailId, emailTable.id),
                    eq(pageReviews.checksum, emailTable.checksum),
                    eq(pageReviews.authority, "member"),
                    eq(pageReviews.actorUserId, ledgerParty.userId),
                    isNotNull(pageReviews.classification),
                  ),
                )
                .where(
                  and(
                    inArray(
                      emailTable.id,
                      rows.map((row) => row.id),
                    ),
                    notDeleted(emailTable),
                    notDeleted(ledgerParty),
                  ),
                )
                .orderBy(desc(pageReviews.createdAt), desc(pageReviews.id));
            })(),
        readCachedEmailPurchaseLinks(db, rows, scope),
        viewer === null || rows.length === 0
          ? []
          : unwrapDb(db)
              .select({ id: ledgerParty.id })
              .from(ledgerParty)
              .where(
                and(
                  inArray(
                    ledgerParty.id,
                    rows.map((row) =>
                      parseEntityId("ledgerParty", row.ledgerPartyId),
                    ),
                  ),
                  eq(ledgerParty.userId, userId.parse(viewer.userId)),
                ),
              ),
      ]);
      const latestReviews = new Map<
        typeof emailTable.$inferSelect.id,
        (typeof reviews)[number]
      >();
      for (const review of reviews)
        if (!latestReviews.has(review.emailId))
          latestReviews.set(review.emailId, review);
      const heldHistory = rows.length
        ? await unwrapDb(db)
            .select({ id: emailTable.id })
            .from(emailTable)
            .where(
              and(
                inArray(
                  emailTable.id,
                  rows.map((row) => row.id),
                ),
                historyHeldEmailSql(),
              ),
            )
        : [];
      const outcomes = new Map(
        rows.flatMap((row) => {
          const outcome = parseEmailImportOutcomeDetail(row);
          return outcome ? [[row.id, outcome] as const] : [];
        }),
      );
      return {
        reviews: latestReviews,
        linked: new Map(
          [...purchaseLinks].map(([id, value]) => [id, value.linked]),
        ),
        reviewConflict: new Map(
          associations.map((row) => [row.id, row.reviewConflict]),
        ),
        importOutcome: outcomes,
        purchaseLinks,
        heldHistory: new Set(heldHistory.map(({ id }) => id)),
        viewerParties: new Set<string>(owners.map((row) => row.id)),
      };
    });
    const shopOrders = bind.ids(({ db, ids }) =>
      loadShopOrdersByEmailIds(db, ids),
    );
    return [
      shopOrders.fields(
        rawEmailOut.pick({ shopOrders: true }),
        (row, loaded) => ({
          shopOrders: loaded.get(row.id) ?? [],
        }),
      ),
      facts.fields(
        rawEmailOut.pick({
          relevanceLabel: true,
          storedProjectionVersions: true,
          linked: true,
          reviewConflict: true,
          purchaseLinks: true,
          ownedByViewer: true,
          linkState: true,
          importOutcome: true,
          importOutcomeDetail: true,
          reviewedClassification: true,
          reviewedClassificationReason: true,
        }),
        (row, loaded) => ({
          relevanceLabel: loaded.heldHistory.has(row.id)
            ? "History saved for scoped import"
            : relevanceLabel(
                mailboxClassification.nullable().parse(row.classification),
                mailboxClassificationStage
                  .nullable()
                  .parse(row.classificationStage),
              ),
          linked: loaded.linked.get(row.id) ?? null,
          reviewConflict: loaded.reviewConflict.get(row.id) ?? false,
          storedProjectionVersions: {
            linked: loaded.purchaseLinks.get(row.id)?.computedAt ?? null,
            importOutcome: loaded.purchaseLinks.get(row.id)?.computedAt ?? null,
            linkState: loaded.purchaseLinks.get(row.id)?.computedAt ?? null,
            purchaseLinks: loaded.purchaseLinks.get(row.id)?.computedAt ?? null,
          },
          purchaseLinks: loaded.purchaseLinks.get(row.id)?.links ?? null,
          ownedByViewer: loaded.viewerParties.has(row.ledgerPartyId),
          linkState: loaded.purchaseLinks.has(row.id)
            ? strongestLinkState(loaded.purchaseLinks.get(row.id)?.links ?? [])
            : null,
          importOutcome: loaded.importOutcome.get(row.id)?.outcome ?? null,
          importOutcomeDetail: loaded.importOutcome.get(row.id) ?? null,
          reviewedClassification:
            loaded.reviews.get(row.id)?.classification ?? null,
          reviewedClassificationReason:
            loaded.reviews.get(row.id)?.reason ?? null,
        }),
      ),
    ];
  },
};

/** Use the report's sender/proof/accepted-evidence union, rather than the narrower related-Email scope. */
async function loadCoverageScope(
  db: Database | DrizzleTransaction,
  window?: { keys: readonly string[]; from: string; to: string },
) {
  const eligible = and(
    notDeleted(emailTable),
    window
      ? gte(emailTable.receivedAt, householdDateTime(window.from))
      : undefined,
    window
      ? lt(
          emailTable.receivedAt,
          householdDateTime(shiftPlainDate(window.to, 1)),
        )
      : undefined,
  );
  const [identities, senders] = await Promise.all([
    unwrapDb(db)
      .select({
        id: vendor.id,
        systemKey: vendor.systemKey,
        website: vendor.website,
        orderEmailSenders: vendor.orderEmailSenders,
      })
      .from(vendor)
      .where(
        and(
          notDeleted(vendor),
          window
            ? sql`${vendor.shortcode} = ANY(${textArrayParam(window.keys)})`
            : isNull(vendor.systemKey),
        ),
      ),
    unwrapDb(db)
      .selectDistinct({ sender: emailTable.sender })
      .from(emailTable)
      .where(eligible),
  ]);
  const vendorsByTerm = new Map<string, Set<string>>();
  for (const identity of identities)
    for (const term of identity.systemKey === null
      ? vendorSearchTerms(identity)
      : []) {
      const ids = vendorsByTerm.get(term) ?? new Set<string>();
      ids.add(identity.id);
      vendorsByTerm.set(term, ids);
    }
  const candidates = senders.flatMap(({ sender }) => {
    const address = senderAddress(sender);
    const domain = address ? distinctSenderDomain(address) : null;
    const ids = new Set([
      ...(address ? (vendorsByTerm.get(address) ?? []) : []),
      ...(domain ? (vendorsByTerm.get(domain) ?? []) : []),
    ]);
    return sender ? [...ids].map((id) => ({ sender, vendor: id })) : [];
  });
  const rows = requestedRows(
    candidates,
    { sender: "text", vendor: "uuid" },
    "candidates",
  );
  return {
    candidates: sql`SELECT candidates.sender, candidates.vendor FROM ${rows.from}`,
    eligible,
    requestedVendors: window ? identities.map(({ id }) => id) : undefined,
  };
}

const importAccountScope = listPrepare(async (db, filters) => {
  const parsed = parseInput(
    emailFiltersSchema.pick({ importAccountId: true }),
    filters,
  );
  const codes = oneOrManyValues(parsed.importAccountId) ?? [];
  if (codes.length === 0) return { accountIds: null as string[] | null };
  const rows = await unwrapDb(db)
    .select({ id: vendorAccount.id })
    .from(vendorAccount)
    .where(
      and(inArray(vendorAccount.shortcode, codes), notDeleted(vendorAccount)),
    );
  return { accountIds: rows.map((row) => row.id) };
});

const coverageScope = listPrepare((db) => loadCoverageScope(db));

/** Reuse the coverage population for independent Vendor sparklines. */
export async function seedEmailCoverageWindow(
  db: Database,
  keys: readonly string[],
  from: string,
  to: string,
) {
  return [
    [coverageScope, await loadCoverageScope(db, { keys, from, to })],
  ] as const;
}

export const emailScaffold = listScaffold("email", emailTable, {
  readSchema: emailRepositoryReadSchema,
  population: (filters) => {
    const after =
      "relevanceAfter" in filters
        ? parseInput(
            emailFiltersSchema.shape.relevanceAfter,
            filters.relevanceAfter,
          )
        : undefined;
    return and(
      "pendingRelevance" in filters && filters.pendingRelevance === true
        ? sql`(${emailPendingRelevanceSql()} AND NOT ${historyHeldEmailSql()})`
        : undefined,
      after ? sql`${emailTable.shortcode} > ${after}` : undefined,
    );
  },
  rows: {
    scopeSubjects: scopeSubjectsRows,
    importAccounts: importAccountScope.rows(({ accountIds }) =>
      importOrderEmailAccountRowsSql(accountIds),
    ),
    coverageCandidates: coverageScope.rows(
      ({ candidates, eligible, requestedVendors }) => sql`
      WITH membership AS (
        SELECT ${emailTable.id} AS "owner", candidate.vendor FROM ${emailTable}
        JOIN (${candidates}) candidate(sender, vendor) ON candidate.sender = ${emailTable.sender}
        WHERE ${eligible}
        UNION
        SELECT ${emailTable.id}, ${orderMail.vendorId} FROM ${emailTable}
        JOIN ${orderMail} ON ${orderMail.id} = ${emailTable.orderMailId} AND ${orderMail.ledgerPartyId} = ${emailTable.ledgerPartyId}
        WHERE ${eligible} AND ${orderMail.vendorId} IS NOT NULL
        UNION
        SELECT ${emailTable.id}, p."vendorId" FROM ${emailTable}
        JOIN "EmailPurchaseLink" epl ON epl."emailId" = ${emailTable.id}
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
        JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")}
        LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
        WHERE ${eligible}
          AND ${purchaseOwnerMatchesPartySql({
            purchaserOverrideId: sql`p."purchaserOverrideId"`,
            accountPartyId: sql`va."ledgerPartyId"`,
            partyId: sql`${emailTable.ledgerPartyId}`,
          })}
      )
      SELECT membership."owner", membership.vendor, stages.stage FROM membership
      JOIN ${emailTable} ON ${emailTable.id} = membership."owner"
      CROSS JOIN LATERAL (VALUES
        (${mailCoverageStage.enum.known}::text, true),
        (${mailCoverageStage.enum.classified}::text, ${emailTable.classification} IS NOT NULL),
        (${mailCoverageStage.enum.retained}::text, ${emailTable.contentClearedAt} IS NULL AND EXISTS (SELECT 1 FROM ${orderMail} WHERE ${orderMail.id} = ${emailTable.orderMailId} AND ${orderMail.ledgerPartyId} = ${emailTable.ledgerPartyId})),
        (${mailCoverageStage.enum.linked}::text, EXISTS (
          SELECT 1 FROM "EmailPurchaseLink" epl
          JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")}
          LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
          WHERE epl."emailId" = ${emailTable.id}
            AND p."vendorId" = membership.vendor
            AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
            AND ${purchaseOwnerMatchesPartySql({
              purchaserOverrideId: sql`p."purchaserOverrideId"`,
              accountPartyId: sql`va."ledgerPartyId"`,
              partyId: sql`${emailTable.ledgerPartyId}`,
            })}
        ))
      ) stages(stage, included)
      WHERE stages.included ${requestedVendors ? sql`AND membership.vendor = ANY(${uuidArrayParam(requestedVendors)})` : sql``}
    `,
    ),
  },
  derived: {
    // Ties read newest first in either direction.
    linkState: emailScope.value(({ scope, fixedLinkState }) => [
      // A single included state fixes the rank; retain date and stable ties.
      fixedLinkState ? sql`0::integer` : emailLinkRankSql(scope),
      { sql: sql`${emailTable.receivedAt}`, direction: "desc" },
    ]),
    scopeLinkState: emailScope.value(({ scope }) => emailLinkStateSql(scope)),
    linked: cachedEmailLinkedSql(),
    reviewConflict: emailReviewConflictSql(),
    importOutcome: emailImportOutcomeSql(),
    purchaseId: inScope,
    vendorId: inScope,
    vendorAccountId: inScope,
  },
  read: {
    ...emailRead,
    columns: {
      displayName: sql<string>`COALESCE(NULLIF(${trimTextSql(outer(emailTable.subject))}, ''), NULLIF(${trimTextSql(outer(emailTable.sender))}, ''), ${outer(emailTable.shortcode)})`,
    },
  },
});

export const emailRepository = defineRepository("email", {
  schemas: emailSchemaBindings,
  scaffold: emailScaffold,
});
