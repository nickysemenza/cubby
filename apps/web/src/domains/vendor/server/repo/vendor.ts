import type { ActorContext } from "@cubby/schemas/context";
import type {
  VendorCreateInput,
  VendorUpdateData,
} from "@cubby/schemas/entity-contracts/vendor";
import {
  vendorRawOut as rawVendorOut,
  type VendorRawOut as RawVendorOut,
} from "@cubby/schemas/entity-contracts/vendor";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  type PurchaseId,
  type ImageId,
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import { isDisplayableImageFile } from "@cubby/schemas/image";
import { imageAssociationRole } from "@cubby/schemas/image-processing";
import {
  scopedPositionState,
  currentScopedPosition,
  type MailSearchState,
} from "@cubby/schemas/mailbox-research";
import { vendorSpendingProfile } from "@cubby/schemas/spending-classification";
import {
  compactStatementMerchantKey,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";
import type {
  MergeVendorsInput,
  VendorMergePreviewOut,
  VendorMergeSummaryOut,
  VendorOptionsOut,
} from "@cubby/schemas/vendor";
import {
  vendorEmailSenderPolicies,
  vendorAgentHints,
} from "@cubby/schemas/vendor-import-fields";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  sql,
} from "drizzle-orm";
import { uniqBy } from "es-toolkit";
import { z } from "zod";

import { foldBrandColors } from "~/domains/color/server/repo/color";
import { validateProductPolicy } from "~/domains/expense/server/repo/inheritance-validation";
import {
  refreshRepointedBrandProducts,
  refreshRepointedPurchases,
} from "~/domains/financial-transaction/server/repo/spending-predictions";
import { withInTransactionForeignPurchaseFx } from "~/domains/fx/server/repo/fx-snap";
import { reapUnreferencedImages } from "~/domains/image/server/repo/image";
import { displayableImageSql } from "~/domains/image/server/repo/image-displayability";
import { repointVendorIdentifierSources } from "~/domains/product/server/repo/product-identifier-source";
import { readCompletedControlledSearches } from "~/domains/purchase-import/server/repo/controlled-mail-import";
import { loadGmailCursor } from "~/domains/purchase-import/server/repo/gmail/persistence";
import { listMemberMailboxes } from "~/domains/purchase-import/server/repo/gmail/targets";
import { vendorSearchTerms } from "~/domains/purchase-import/server/repo/gmail/vendor-identity";
import { vendorMailQueries } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-scope";
import { lockSenderAttributionAddress } from "~/domains/purchase-import/server/repo/sender-attribution";
import { rekeyMergedVendorOrders } from "~/domains/purchase-money/server/repo/order-identity";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  assertBookingFolds,
  bookingFoldBlockers,
  bookingSum,
  incurredSum,
  planFold,
  readPurchaseBookings,
  type BookingFold,
} from "~/domains/purchase/server/repo/booking-fold";
import { receiptLineBlocker } from "~/domains/purchase/server/repo/booking-fold-lines";
import {
  purchaseMissingItemizationSql,
  purchaseHasPrimaryDocumentSql,
} from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { vendorEvidenceFieldResolutionsSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import type { DuplicateSourceOrderPlan } from "~/domains/purchase/server/repo/source-order-fold";
import {
  planDuplicateSourceOrder,
  verifyDuplicateSourceOrder,
} from "~/domains/purchase/server/repo/source-order-fold";
import { repointShipmentCarrierReferences } from "~/domains/shipment/server/repo/carrier-references";
import { lockShipmentWrites } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { assertAssignableSpendingCategory } from "~/domains/spending-category/server/repo/assignable";
import { assertReviewedSpendingClassification } from "~/domains/spending-category/server/repo/spending-classification-review-authorization";
import { foldVendorAccountsInto } from "~/domains/vendor-account/server/repo/vendor-account";
import { vendorPurchaseFolds } from "~/domains/vendor/server/policy/purchase-folds";
import {
  compactVendorNameCollisions,
  preferredVendor,
  vendorNameResolution,
} from "~/domains/vendor/server/policy/vendor-identity";
import { vendorStatementLabels } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { vendorSnapshotOrLiveSql } from "~/domains/vendor/server/repo/read-snapshot";
import { vendorSearch } from "~/domains/vendor/server/repo/search-read-vendor";
import {
  readDistinctVendorPairs,
  vendorPair,
} from "~/domains/vendor/server/repo/vendor-name-match";
import { enterVendorNameWrite } from "~/domains/vendor/server/repo/vendor-name-write";
import { vendorRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.vendor.gen";
import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import { externalSource } from "~/server/db/external-identifier-tables";
import {
  getDb,
  runAfterCommit,
  databaseForTransaction,
  isTransaction,
  unwrapDb,
  withTransaction,
  withTransactionDatabase,
  withTransactionOn,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  lockAndValidateForDelete,
  shortcodeSetCondition,
} from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  entityAttachment,
  expense,
  image,
  product,
  productCategory,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import { withWriteReceipt } from "~/server/db/write-recorder";
import { agentHintsLabel } from "~/server/entity-kernel/repo/detail-display-labels";
import { resolveEntityAttachments } from "~/server/entity-kernel/repo/entity-display-image";
import { patchEntityRows } from "~/server/entity-kernel/repo/entity-patch";
import {
  readMutationById,
  writerResult,
  createEntityReader,
  defineMutationWriter,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import {
  replaceSingularAttachment,
  singularAttachmentImageIds,
} from "~/server/entity-kernel/repo/singular-attachment";
import { resolveNames } from "~/server/entity-kernel/resolve";
import { AppError, createAppError } from "~/server/errors/app-error";
import { isUniqueViolation } from "~/server/errors/db-errors";
import { DECLARED_EDGE_MERGE_HOOKS } from "~/server/generated/declared-edges.gen";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { loadVendorPurchaseEvidence } from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { listPrepare } from "~/server/generic/list/repo/field-compiler";
import { declaredRollup } from "~/server/generic/list/repo/field-compiler";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  finalizeMerge,
  mergeNotes,
  repointEdge,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { isDirectMember } from "~/server/lib/member-actor";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";
import { recordTargetedRepairHints } from "~/server/workflows/targeted-repair";

import { loadVendorCategoryEvidence } from "./vendor-suggestion-context";

const recordSubject = (entity: string, id: string) => `${entity}:${id}`;

/** Serializes a Vendor write that may touch Purchases under the money lock. */
const withMoneyLockTransaction = <T>(
  db: Database,
  fn: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> =>
  withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    return fn(tx);
  });

type DecisionRecord = {
  channel: "identity" | "assignment" | "veto" | "rejection";
  kind: typeof decision.$inferInsert.kind;
  subject: string;
  field?: string | null;
  value?: unknown;
};

/**
 * Appends identity and assignment `Decision`s directly (ADR 0036). An identity
 * decision stores its unordered pair with `subject` sorting first.
 */
async function recordDecisions(
  db: Database,
  actor: ActorContext,
  decisions: readonly DecisionRecord[],
): Promise<void> {
  if (!decisions.length) return;
  await getDb(db)
    .insert(decision)
    .values(
      decisions.map((entry) => {
        if (entry.channel !== "identity" && entry.channel !== "assignment")
          throw new Error(`Vendor merge records no ${entry.channel} decision`);
        if (!entry.field)
          throw new Error(`A ${entry.channel} decision names its field`);
        const [subject, other] =
          entry.channel === "identity"
            ? [entry.subject, entry.field].sort()
            : [entry.subject, null];
        return {
          channel: entry.channel,
          subject: subject,
          slot: entry.channel === "identity" ? other! : entry.field,
          field: entry.channel === "identity" ? null : entry.field,
          kind: entry.kind,
          // SAFETY: callers pass JSON-serializable decision values (ids, strings, plain objects).
          value: (entry.value ?? null) as typeof decision.$inferInsert.value,
          other: other ?? null,
          actorKind:
            actor.channel === "system"
              ? ("system" as const)
              : actor.agentId
                ? ("agent" as const)
                : ("member" as const),
          actorId: actor.agentId ?? actor.userId,
        };
      }),
    );
}

const logoRole = sqlEnumConstant(
  imageAssociationRole,
  imageAssociationRole.enum.logo,
);

/**
 * `purchaseCount` and `spend`, as correlated scalar subqueries rather than a
 * `GROUP BY` join.
 *
 * Two reasons for subqueries over joins: the count query for pagination stays
 * untouched, and summing expenses through a join would multiply the vendor row
 * by its purchases and then by their expenses — the classic fan-out double-count.
 * Nesting keeps each aggregate independent.
 *
 * Both guard `deletedAt` at BOTH levels. A soft-deleted charge's expenses must
 * not reach a vendor's spend, and an emptied charge (expenses deleted, charge
 * kept) must read as zero rather than as its old total.
 *
 * `related()` renders every reference qualified. This file is where Drizzle's
 * bare-column trap showed its loud face: interpolated columns emitted
 * `WHERE "vendorId" = "id"`, which made `/vendors` fail outright with
 * `column reference "id" is ambiguous` and made the seller roster silently
 * count 0.
 */
const vendorPurchases = () =>
  related(purchase, (p) => eq(p.vendorId, outer(vendor.id)));
const vendorBrandedProducts = () =>
  related(product, (g) => eq(g.brandId, outer(vendor.id)));

// Declared rollups (`vendor.model.derived`); the manifest owns their SQL.
const vendorPurchaseCount = declaredRollup("vendor", "purchaseCount", vendor);

const role = rawVendorOut.shape.role.enum;
const vendorRole = sql<RawVendorOut["role"]>`(SELECT CASE
  WHEN roles.seller AND roles.brand THEN ${sqlEnumConstant(rawVendorOut.shape.role, role.both)}
  WHEN roles.seller THEN ${sqlEnumConstant(rawVendorOut.shape.role, role.seller)}
  WHEN roles.brand THEN ${sqlEnumConstant(rawVendorOut.shape.role, role.brand)}
  ELSE ${sqlEnumConstant(rawVendorOut.shape.role, role.unused)} END
  FROM (SELECT ${vendorPurchases().exists()} AS seller,
    ${vendorBrandedProducts().exists()} AS brand) roles)`;

const vendorBrandCategoryCount = vendorBrandedProducts()
  .join(productCategory, (pc, g) => eq(pc.id, g.categoryId))
  .countDistinct((pc) => pc.id);

const vendorPurchasedBrandProductCount = vendorBrandedProducts()
  .where((g) =>
    related(expense, (e) => eq(e.productId, g.id))
      .join(purchase, (p, e) => eq(p.id, e.purchaseId))
      .exists(),
  )
  .count();

// Brand attribution requires a linked live Product. Seller spend also includes
// unlinked lines; these two sums overlap and must never be added together.
const vendorBrandSpend = vendorBrandedProducts()
  .join(expense, (e, g) => eq(e.productId, g.id))
  .where((e) => related(purchase, (p) => eq(p.id, e.purchaseId)).exists())
  .where((e) => actualExpense(e.future))
  .sum((e) => sql`${e.cost}::numeric / 100`);

const vendorDocumentedPurchaseCount = sql<number>`(SELECT count(*)::int FROM "Purchase" vp
  WHERE vp."vendorId"=${outer(vendor.id)} AND ${notDeleted("vp")}
    AND ${purchaseHasPrimaryDocumentSql("vp")})`;

const vendorMissingItemizationCount = sql<number>`(SELECT count(*)::int FROM "Purchase" vp
  WHERE vp."vendorId"=${outer(vendor.id)} AND ${notDeleted("vp")}
    AND ${purchaseMissingItemizationSql("vp")})`;

const vendorLatestPurchaseDate = vendorPurchases().max<string>((p) => p.date);

/**
 * Each live Vendor's Mail search state (`MailSearchState`) across every
 * member's connected Google mailbox, by Vendor id; a Vendor with no searches
 * is absent. Computed here rather than in SQL: the website's search needs the
 * public suffix list (`vendorMailQueries`), and keyed lookups keep it linear in
 * searches plus stored coverage entries.
 */
async function loadVendorMailSearch(
  client: Database | DrizzleTransaction,
  ids?: readonly VendorId[],
  shortcodes?: readonly string[],
): Promise<Record<string, MailSearchState>> {
  const db = isTransaction(client) ? databaseForTransaction(client) : client;
  const [rows, mailboxes] = await Promise.all([
    getDb(db)
      .select({
        id: vendor.id,
        shortcode: vendor.shortcode,
        website: vendor.website,
        orderEmailSenders: vendor.orderEmailSenders,
      })
      .from(vendor)
      .where(
        and(
          notDeleted(vendor),
          ids ? inArray(vendor.id, [...ids]) : undefined,
          shortcodes
            ? shortcodeSetCondition(sql`${vendor.shortcode}`, [...shortcodes])
            : undefined,
        ),
      ),
    listMemberMailboxes(db),
  ]);
  const attributions = new Map(
    (
      await readSenderAttributions(
        db,
        rows.flatMap((row) => row.orderEmailSenders),
      )
    ).map((row) => [row.sender, row.vendorId]),
  );
  const [cursors, controlledSearches] = await Promise.all([
    Promise.all(
      mailboxes.map(async (mailbox) => {
        const { coverage } = await loadGmailCursor(db, mailbox);
        return coverage;
      }),
    ),
    readCompletedControlledSearches(
      db,
      rows.map((row) => row.id),
    ),
  ]);
  return Object.fromEntries(
    rows.flatMap((row) => {
      const queries = vendorMailQueries(
        row.id,
        vendorSearchTerms({
          ...row,
          orderEmailSenders: row.orderEmailSenders.filter(
            (address) =>
              attributions.get(address.trim().toLowerCase()) === row.shortcode,
          ),
        }),
      );
      if (queries.length === 0) return [];
      const states = cursors.flatMap((cursor, index) =>
        queries.map((query) => {
          const mailbox = mailboxes[index];
          const completed = mailbox
            ? controlledSearches.get(
                `${row.id}/${mailbox.ledgerPartyId}/${mailbox.mailboxId}`,
              )
            : undefined;
          return scopedPositionState(
            currentScopedPosition(cursor, query, completed),
          );
        }),
      );
      const state: MailSearchState =
        states.length > 0 && states.every((value) => value === "done")
          ? "done"
          : states.some((value) => value !== "not_started")
            ? "in_progress"
            : "not_started";
      return [[row.id, state]];
    }),
  );
}

/** The prepared state of the row's Vendor: one keyed lookup per row. */
const vendorMailSearchSql = (states: Record<string, MailSearchState>) =>
  sql<MailSearchState | null>`(${JSON.stringify(states)}::jsonb ->> (${sql.raw('"Vendor"."id"')}::text))`;

// Query membership needs the whole filtered population; projection-only reads
// load their page's states through the binding below.
const requestedIds = z.object({ ids: z.array(z.string()).optional() });
const vendorMailSearch = listPrepare((db, values) =>
  loadVendorMailSearch(db, undefined, requestedIds.parse(values).ids),
);

const vendorHasDisplayableLogo = sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityAttachment" logo_att
  JOIN "Image" logo ON logo."id" = logo_att."imageId"
  WHERE logo_att."entityId" = ${sql.raw('"Vendor"."id"')}
    AND logo_att."role" = ${logoRole}
    AND ${notDeleted("logo_att")}
    AND ${notDeleted("logo")}
    AND ${displayableImageSql("logo")}
)`;

/**
 * The Vendor read, stated once: list pages, selected projections and the
 * single-record read all select through it.
 */
export const vendorScaffold = listScaffold("vendor", vendor, {
  readSchema: vendorRepositoryReadSchema,
  derived: {
    role: vendorRole,
    brandCategoryCount: vendorSnapshotOrLiveSql(
      sql`"Vendor"."id"`,
      sql`vrs."brandCategoryCount"`,
      vendorBrandCategoryCount,
    ),
    purchasedBrandProductCount: vendorSnapshotOrLiveSql(
      sql`"Vendor"."id"`,
      sql`vrs."purchasedBrandProductCount"`,
      vendorPurchasedBrandProductCount,
    ),
    brandSpend: vendorSnapshotOrLiveSql(
      sql`"Vendor"."id"`,
      sql`(vrs."brandSpendCents"::numeric / 100)::double precision`,
      vendorBrandSpend,
    ),
    documentedPurchaseCount: vendorSnapshotOrLiveSql(
      sql`"Vendor"."id"`,
      sql`vrs."documentedPurchaseCount"`,
      vendorDocumentedPurchaseCount,
    ),
    missingItemizationCount: vendorSnapshotOrLiveSql(
      sql`"Vendor"."id"`,
      sql`vrs."missingItemizationCount"`,
      vendorMissingItemizationCount,
    ),
    // A vendor with no purchases leads a newest-first list.
    latestPurchaseDate: {
      sql: vendorSnapshotOrLiveSql(
        sql`"Vendor"."id"`,
        sql`vrs."latestPurchaseDate"::date`,
        vendorLatestPurchaseDate,
      ),
      nulls: "high",
    },
    mailSearch: vendorMailSearch.value(vendorMailSearchSql, {
      projection: "binding",
    }),
    needsClassification: sql<boolean>`CASE ${vendor.spendingProfile}
      WHEN ${sqlEnumConstant(vendorSpendingProfile, vendorSpendingProfile.enum.unspecified)} THEN TRUE
      WHEN ${sqlEnumConstant(vendorSpendingProfile, vendorSpendingProfile.enum.mixed_retail)} THEN FALSE
      ELSE ${isNull(vendor.defaultSpendingCategoryId)}
    END`,
    hasLogo: sql`${vendorHasDisplayableLogo}`,
  },
  read: {
    optionCount: "purchaseCount",
    search: vendorSearch,
    evidence: { purchaseCount: loadVendorPurchaseEvidence },
    columns: {
      fieldResolutions: vendorEvidenceFieldResolutionsSql("Vendor"),
      // One correlated lookup in the row query rather than a second statement.
      identifierIssuer: sql<string | null>`(
        SELECT ${externalSource.slug} FROM ${externalSource}
        WHERE ${externalSource.vendorId} = ${vendor.id} AND ${externalSource.issuer}
        LIMIT 1
      )`,
    },
    references: {
      defaultSpendingCategoryId: {
        kind: "lookup",
        name: "defaultSpendingCategoryName",
        emoji: "defaultSpendingCategoryEmoji",
        missing: "null",
      },
    },
    bindings: (bind) => [
      bind
        .ids(({ db, ids, context }) =>
          context.has(vendorMailSearch)
            ? Promise.resolve(context.get(vendorMailSearch))
            : loadVendorMailSearch(
                db,
                ids.map((id) => parseEntityId("vendor", id)),
              ),
        )
        .fields(rawVendorOut.pick({ mailSearch: true }), (row, states) => ({
          mailSearch: states[row.id] ?? null,
        })),
      bind
        .ids(({ db, ids }) =>
          vendorStatementLabels(
            db,
            ids.map((id) => parseEntityId("vendor", id)),
          ),
        )
        .fields(
          rawVendorOut.pick({ statementLabels: true }),
          (row, labels) => ({
            statementLabels: labels.get(row.id) ?? [],
          }),
        ),
      bind(rawVendorOut.pick({ agentHintsLabel: true }), (row) => ({
        agentHintsLabel: agentHintsLabel(
          vendorAgentHints.parse(row.agentHints),
        ),
      })),
      bind
        .ids(({ db, ids }) => resolveEntityAttachments(db, "vendor", ids))
        .fields(rawVendorOut.pick({ logo: true }), (row, attachments) => ({
          logo:
            attachments
              .get(row.id)
              ?.find(
                (attachment) =>
                  attachment.role === "logo" &&
                  isDisplayableImageFile(attachment),
              ) ?? null,
        })),
      bind
        .ids(({ db, ids }) => loadVendorCategoryEvidence(db, ids))
        .fields(
          rawVendorOut.pick({
            purchasedCategories: true,
            principalLineCount: true,
            unknownCategoryLineCount: true,
          }),
          (row, evidence) => {
            const loaded = evidence.get(row.id);
            if (!loaded) throw new Error(`No category evidence: ${row.id}`);
            return loaded;
          },
          { scope: "detail" },
        ),
    ],
  },
});

const vendorReader = createEntityReader({
  entity: "vendor",
  scaffold: vendorScaffold,
  output: rawVendorOut,
});
/** One live Vendor by internal id; throws `VENDOR_NOT_FOUND`. */
export const readVendorById = vendorReader.getByID;
/** One live Vendor by public code, or null. */
export const readVendor = vendorReader.getByShortcode;

/** The least pg_trgm word similarity at which a Vendor name or alias counts as named in a text. */
const VENDOR_NAMED_SIMILARITY = 0.6;

/**
 * Vendors whose name or an alias appears (allowing small typos) in `text`,
 * best match first, then every system Vendor (Generic / Unbranded) when
 * `systemVendors` is set. Only the text, names, aliases and liveness decide
 * membership and order, so purchases, notes and other Vendor writes leave
 * every other record's question unchanged.
 */
export const vendorsNamedIn = async (
  db: Database,
  text: string,
  limit: number,
  { systemVendors }: { systemVendors: boolean },
): Promise<VendorOptionsOut> => {
  if (limit <= 0) return [];
  const subject = text.trim().toLowerCase();
  // Necessary condition for `word_similarity(c, subject) >= T`: every trigram
  // in the winning extent of `subject` belongs to `show_trgm(subject)`, so the
  // intersection with `show_trgm(c)` must cover at least `T * |show_trgm(c)|`.
  // Materializing the subject's trigrams lets Postgres hash-join candidate
  // names/aliases before running exact `word_similarity` on the handful of hits.
  const { rows } = await getDb(db).execute<{ shortcode: string; name: string }>(
    sql`WITH subj_trgm AS MATERIALIZED (
      SELECT unnest(show_trgm(${subject})) AS trgm
    ),
    candidate_ids AS MATERIALIZED (
      SELECT DISTINCT vt.id
      FROM (
        SELECT v.id, 0::bigint AS ord, show_trgm(lower(v.name)) AS trgms
        FROM "Vendor" v
        WHERE ${notDeleted("v")} AND v."systemKey" IS NULL
        UNION ALL
        SELECT v.id, a.ord, show_trgm(lower(a.alias)) AS trgms
        FROM "Vendor" v
        CROSS JOIN LATERAL unnest(v.aliases) WITH ORDINALITY AS a(alias, ord)
        WHERE ${notDeleted("v")} AND v."systemKey" IS NULL AND cardinality(v.aliases) > 0
      ) vt
      CROSS JOIN LATERAL unnest(vt.trgms) AS t
      JOIN subj_trgm s ON s.trgm = t
      GROUP BY vt.id, vt.ord, vt.trgms
      HAVING count(*) >= (${VENDOR_NAMED_SIMILARITY}::numeric * cardinality(vt.trgms))
    ),
    matched AS (
      SELECT v.shortcode, v.name, false AS "isSystem",
        GREATEST(
          word_similarity(lower(v.name), ${subject}),
          COALESCE((SELECT max(word_similarity(lower(alias), ${subject})) FROM unnest(v.aliases) AS alias), 0)
        ) AS score
      FROM "Vendor" v
      WHERE v.id IN (SELECT id FROM candidate_ids)
    )
    SELECT shortcode, name FROM (
      SELECT shortcode, name, "isSystem", score
      FROM matched
      WHERE score >= ${VENDOR_NAMED_SIMILARITY}
      ${
        systemVendors
          ? sql`UNION ALL
      SELECT v.shortcode, v.name, true AS "isSystem",
        GREATEST(
          word_similarity(lower(v.name), ${subject}),
          COALESCE((SELECT max(word_similarity(lower(alias), ${subject})) FROM unnest(v.aliases) AS alias), 0)
        ) AS score
      FROM "Vendor" v
      WHERE ${notDeleted("v")} AND v."systemKey" IS NOT NULL`
          : sql``
      }
    ) ranked
    ORDER BY "isSystem" ASC, score DESC, name ASC, shortcode ASC
    LIMIT ${limit}`,
  );
  return rows.map((row) => ({
    id: parseShortcodeFor("vendor", row.shortcode),
    name: row.name,
  }));
};

/**
 * Seller choices for a record: the Vendors `text` names (best match first),
 * then the household's `frequent` most-purchased other Vendors in name order,
 * so a new Purchase changes the text only when it moves a Vendor across the
 * cut. System Vendors (Generic / Unbranded) name no seller.
 */
export const sellerVendorOptions = async (
  db: Database,
  text: string,
  { frequent, limit }: { frequent: number; limit: number },
): Promise<VendorOptionsOut> => {
  const [named, ranked] = await Promise.all([
    vendorsNamedIn(db, text, Math.max(limit - frequent, 0), {
      systemVendors: false,
    }),
    getDb(db)
      .select({ shortcode: vendor.shortcode, name: vendor.name })
      .from(vendor)
      .where(and(notDeleted(vendor), isNull(vendor.systemKey)))
      .orderBy(
        desc(vendorPurchaseCount),
        asc(vendor.name),
        asc(vendor.shortcode),
      )
      .limit(limit),
  ]);
  const shown = new Set<string>(named.map((option) => option.id));
  const others = ranked
    .map((row) => ({
      id: parseShortcodeFor("vendor", row.shortcode),
      name: row.name,
    }))
    .filter((option) => !shown.has(option.id))
    .slice(0, frequent)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return [...named, ...others];
};

/** Resolve the requested merchant labels together without creating records. */
export const resolveVendorNames = async (
  db: Database,
  names: readonly string[],
) => {
  const resolved = await resolveNames(
    db,
    "vendor",
    names.map((name) => ({ name })),
    { create: false },
  );
  return resolved.map(({ name, row, candidates }) => {
    const match = row ? preferredVendor([row, ...candidates], name) : undefined;
    return {
      name,
      status: match ? "matched" : row ? "ambiguous" : "missing",
      id: match?.shortcode ?? null,
      vendorName: match?.name ?? null,
      candidates:
        row && !match
          ? [row, ...candidates].map(({ shortcode, name }) => ({
              id: shortcode,
              name,
            }))
          : [],
    } as const;
  });
};

/**
 * Live Vendors that are the same seller as `name`/`website` by identity, not
 * spelling similarity: the same registrable website domain (shared platform
 * and mail domains never count) or the same merchant key of a name or alias.
 */
type VendorIdentityRosterRow = {
  id: VendorId;
  shortcode: string;
  name: string;
  aliases: string[];
  website: string | null;
  createdAt: Date;
};

async function loadEligibleVendorRoster(
  db: Database | DrizzleTransaction,
  options: {
    excludeIds?: readonly VendorId[];
    ordinaryOnly?: boolean;
  } = {},
): Promise<{
  rows: VendorIdentityRosterRow[];
  distinct: ReadonlySet<string>;
}> {
  const rows = await unwrapDb(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
      aliases: vendor.aliases,
      website: vendor.website,
      createdAt: vendor.createdAt,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        options.ordinaryOnly ? isNull(vendor.systemKey) : undefined,
      ),
    );
  const excluded = new Set(options.excludeIds ?? []);
  const distinct = excluded.size
    ? await readDistinctVendorPairs(db)
    : new Set<string>();
  const eligible = excluded.size
    ? rows.filter(
        (row) =>
          !excluded.has(row.id) &&
          ![...excluded].some((id) =>
            distinct.has(vendorPair(id, row.id).join("|")),
          ),
      )
    : rows;
  return { rows: eligible, distinct };
}

function matchVendorIdentityRows(
  rows: readonly VendorIdentityRosterRow[],
  input: { names: readonly string[]; website: string | null },
) {
  const site = distinctWebsiteDomain(input.website);
  const keys = new Set(
    input.names.map(statementMerchantKey).filter((key) => key.length > 0),
  );
  if (!site && !keys.size) return [];
  return rows.flatMap((row) => {
    const sameSite =
      site !== null && distinctWebsiteDomain(row.website) === site;
    const sameKey = [row.name, ...row.aliases].some((value) =>
      keys.has(statementMerchantKey(value)),
    );
    return sameSite || sameKey
      ? [
          {
            ...row,
            basis: sameSite ? ("website" as const) : ("spelling" as const),
          },
        ]
      : [];
  });
}

function matchVendorCompactRows(
  rows: readonly VendorIdentityRosterRow[],
  names: readonly string[],
  distinct: ReadonlySet<string>,
) {
  const trimmedNames = names
    .map((value) => value.trim())
    .filter((value) => compactStatementMerchantKey(value).length > 0);
  if (!trimmedNames.length) return [];
  const matched = new Map<string, VendorIdentityRosterRow>();
  for (const name of trimmedNames) {
    for (const row of compactVendorNameCollisions(rows, name, distinct)) {
      matched.set(row.id, row);
    }
  }
  return [...matched.values()];
}

export async function vendorIdentityMatches(
  db: Database | DrizzleTransaction,
  input: {
    names: readonly string[];
    website: string | null;
    excludeIds?: readonly VendorId[];
    ordinaryOnly?: boolean;
  },
) {
  const site = distinctWebsiteDomain(input.website);
  const hasKey = input.names.some(
    (name) => statementMerchantKey(name).length > 0,
  );
  if (!site && !hasKey) return [];
  const { rows } = await loadEligibleVendorRoster(db, input);
  return matchVendorIdentityRows(rows, input);
}

/**
 * Live Vendors whose name or alias collides with any of `names` after stripping
 * whitespace and punctuation (e.g., "Acme Ofwidgets" vs "Acme of Widgets"),
 * excluding exact `statementMerchantKey` matches and pairs marked distinct.
 */
export async function findVendorCompactCollisions(
  db: Database | DrizzleTransaction,
  input: {
    names: readonly string[];
    excludeIds?: readonly VendorId[];
    ordinaryOnly?: boolean;
  },
) {
  const hasUsableName = input.names.some(
    (value) => compactStatementMerchantKey(value.trim()).length > 0,
  );
  if (!hasUsableName) return [];
  const { rows, distinct } = await loadEligibleVendorRoster(db, input);
  return matchVendorCompactRows(rows, input.names, distinct);
}

/** Resolve a unique name or alias under the same gate that protects creation. */
export const findOrCreateVendor = async (
  db: Database | DrizzleTransaction,
  name: string,
  identity?: {
    website: string | null;
    distinctFrom?: readonly string[];
    excludeIds?: readonly VendorId[];
    actor?: ActorContext;
    brand?: boolean;
  },
): Promise<VendorId> => {
  const trimmed = name.trim();
  const normalizedName = statementMerchantKey(trimmed);
  const compactLockKey = compactStatementMerchantKey(trimmed) || normalizedName;
  return withTransactionOn(db, async (tx) => {
    await enterVendorNameWrite(tx);
    await advisoryXactLock(tx, "vendor-name", compactLockKey);
    const cleared = new Set(identity?.distinctFrom ?? []);
    const byName = await vendorIdentityMatches(tx, {
      names: [trimmed],
      website: null,
      excludeIds: identity?.excludeIds,
      ordinaryOnly: identity?.brand,
    });
    const distinct =
      byName.length > 1 && !identity?.brand
        ? await readDistinctVendorPairs(tx)
        : new Set<string>();
    const named = vendorNameResolution(
      byName,
      trimmed,
      distinct,
      identity?.distinctFrom,
      {
        allowLoose: !identity?.brand,
      },
    );
    if (named.kind === "match") return named.row.id;
    if (named.kind === "ambiguous")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${identity?.brand ? "Brand" : "Vendor"} name "${trimmed}" matches ${named.candidates.map(({ shortcode }) => shortcode).join(", ")}. Name the intended Vendor by id.`,
      );

    const byCompact = await findVendorCompactCollisions(tx, {
      names: [trimmed],
      excludeIds: identity?.excludeIds,
      ordinaryOnly: identity?.brand,
    });
    const compactMatches = byCompact.filter(
      (row) => !cleared.has(row.shortcode),
    );
    if (compactMatches.length)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `${identity?.brand ? "Brand" : "Vendor"} "${trimmed}" closely matches ${compactMatches
          .map((row) => `${row.shortcode} ("${row.name}")`)
          .join(
            ", ",
          )} by spacing or punctuation. Reuse the intended Vendor by id (and add a verified alias), or mark each in vendor.distinctFrom.`,
      );

    const bySite = identity?.website
      ? await vendorIdentityMatches(tx, {
          names: [],
          website: identity.website,
          excludeIds: identity.excludeIds,
        })
      : [];
    const siteMatches = bySite.filter((row) => !cleared.has(row.shortcode));
    if (siteMatches.length)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Vendor "${trimmed}" shares a website domain with ${siteMatches
          .map((row) => row.shortcode)
          .join(
            ", ",
          )}. Name the intended Vendor by id or mark each in vendor.distinctFrom.`,
      );

    let row: typeof vendor.$inferSelect;
    try {
      row = await tx.transaction((sp) =>
        insertWithShortcode(sp, "vendor", {
          name: trimmed,
          ...(identity?.website ? { website: identity.website } : {}),
        }),
      );
    } catch (error) {
      if (!isUniqueViolation(error, "Vendor_name_live_key")) throw error;
      const raced = await vendorIdentityMatches(tx, {
        names: [trimmed],
        website: null,
        excludeIds: identity?.excludeIds,
        ordinaryOnly: identity?.brand,
      });
      const winner = raced.find(
        (candidate) => statementMerchantKey(candidate.name) === normalizedName,
      );
      if (winner) return winner.id;
      throw error;
    }
    if (identity?.actor && cleared.size) {
      const candidates = new Set(
        [...byName, ...byCompact, ...bySite]
          .filter((other) => cleared.has(other.shortcode))
          .map((other) => other.id),
      );
      if (candidates.size) {
        await recordDecisions(
          databaseForTransaction(tx),
          identity.actor,
          [...candidates].map((other) => {
            const [subject, field] = vendorPair(row.id, other);
            return {
              channel: "identity" as const,
              kind: "distinct" as const,
              subject,
              field,
            };
          }),
        );
      }
    }
    return row.id;
  });
};

export const createVendor = vendorReader.createWriter(
  async (
    tx,
    input: VendorCreateInput & { distinctFrom?: readonly VendorShortcode[] },
  ) => {
    // Serialize Vendor identity/compact-name collision checks and insertion
    // under the same money lock used by `findOrCreateVendor` and alias updates.
    await enterVendorNameWrite(tx);
    const { distinctFrom, ...data } = input;
    const values = await ENTITY_STORED_WRITES.vendor.create(tx, data);
    await assertAssignableSpendingCategory(
      tx,
      values.defaultSpendingCategoryId,
    );
    const candidateNames = [values.name, ...(values.aliases ?? [])];
    const { rows: roster, distinct } = await loadEligibleVendorRoster(tx);
    const matches = matchVendorIdentityRows(roster, {
      names: candidateNames,
      website: values.website ?? null,
    });
    const compactMatches = matchVendorCompactRows(
      roster,
      candidateNames,
      distinct,
    );
    const names = new Set(candidateNames.map(statementMerchantKey));
    const unresolved = matches.filter(
      (row) =>
        !distinctFrom?.some((code) => code === row.shortcode) ||
        [row.name, ...row.aliases].some((name) =>
          names.has(statementMerchantKey(name)),
        ),
    );
    const unresolvedCompact = compactMatches.filter(
      (row) => !distinctFrom?.some((code) => code === row.shortcode),
    );
    if (unresolved.length)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Vendor identity matches ${unresolved.map((row) => `${row.name} (${row.shortcode})`).join(", ")}. Select the existing Vendor or use Create distinct Vendor for a shared website.`,
      );
    if (unresolvedCompact.length)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Vendor "${values.name}" closely matches ${unresolvedCompact.map((row) => `${row.name} (${row.shortcode})`).join(", ")} by spacing or punctuation. Select the existing Vendor (and add a verified alias) or pass distinctFrom.`,
      );
    return values;
  },
  writerResult,
);

export async function decideVendorIdentity(
  db: Database,
  codes: readonly VendorShortcode[],
  actor: ActorContext,
  kind: "same" | "distinct" = "distinct",
  fromFirstOnly = false,
) {
  if (kind === "same" && !isDirectMember(actor))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A member must confirm Same Vendor.",
    );
  await withMoneyLockTransaction(db, async (tx) => {
    const ids = await Promise.all(
      codes.map((code) => resolveOrThrow(tx, "vendor", code)),
    );
    await recordDecisions(
      databaseForTransaction(tx),
      actor,
      ids.slice(0, fromFirstOnly ? 1 : ids.length).flatMap((left, index) =>
        ids
          .slice(index + 1)
          .filter((right) => right !== left)
          .map((right) => {
            const [subject, field] = vendorPair(left, right);
            return {
              channel: "identity" as const,
              kind,
              subject,
              field,
            };
          }),
      ),
    );
  });
}

/** A pre-lock roster is only a candidate lock set, never the authoritative edit state. */
async function lockVendorSenderSet(
  tx: DrizzleTransaction,
  ids: VendorId[],
  additions: readonly string[] = [],
) {
  const before = await tx
    .select({ senders: vendor.orderEmailSenders })
    .from(vendor)
    .where(and(inArray(vendor.id, ids), notDeleted(vendor)));
  const locked = new Set(
    [...before.flatMap((row) => row.senders), ...additions].map((address) =>
      address.trim().toLowerCase(),
    ),
  );
  for (const address of [...locked].sort())
    await lockSenderAttributionAddress(tx, address);
  const current = await tx
    .select({ id: vendor.id, senders: vendor.orderEmailSenders })
    .from(vendor)
    .where(and(inArray(vendor.id, ids), notDeleted(vendor)))
    .orderBy(vendor.id)
    .for("no key update");
  if (
    current.some((row) =>
      row.senders.some((address) => !locked.has(address.trim().toLowerCase())),
    )
  ) {
    // Acquiring a newly discovered key while holding Vendor locks would invert lock order.
    // The snapshot owner must restart the whole transaction and rebuild its lock set.
    throw Object.assign(
      new Error(
        "Vendor sender addresses changed while acquiring locks; retry the transaction.",
      ),
      { code: "40001" },
    );
  }
  return current;
}

/**
 * After a member maps a sender: admit the Emails it unblocks now, then queue
 * targeted checks for the affected sender and vendor(s) instead of a full walk.
 */
export const wakeSenderRecheck = async (
  db: Database,
  hints?: {
    senders?: readonly string[];
    vendorIds?: readonly string[];
  },
) => {
  const requestedAt = new Date().toISOString();
  await publishBackgroundTasks(db, [
    { kind: "maintenance.purchase-discovery", wake: "mail", requestedAt },
  ]);
  if (hints?.senders?.length || hints?.vendorIds?.length) {
    await recordTargetedRepairHints(db, {
      senders: hints.senders,
      vendorIds: hints.vendorIds,
    });
  } else {
    await publishBackgroundTasks(db, [
      { kind: "maintenance.purchase-discovery", wake: "targeted", requestedAt },
    ]);
  }
};

type VendorWriterData = VendorUpdateData &
  Partial<
    Pick<VendorCreateInput, "spendingProfile" | "defaultSpendingCategoryId">
  >;

export const updateVendor = defineMutationWriter({
  entity: "vendor",
  read: async (
    receipt: MutationReceipt<"vendor">,
    db: Database,
    _shortcode: VendorShortcode,
    _data: VendorWriterData,
    _actor: ActorContext,
  ) => readMutationById(readVendorById, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    shortcode: VendorShortcode,
    data: VendorWriterData,
    actor: ActorContext,
  ) => {
    const id = await resolveOrThrow(db, "vendor", shortcode);
    let previousSenders: readonly string[] = [];

    await withMoneyLockTransaction(db, async (tx) => {
      const defaultSpendingCategoryId =
        data.defaultSpendingCategoryId === undefined
          ? undefined
          : data.defaultSpendingCategoryId === null
            ? null
            : await resolveOrThrow(
                tx,
                "spendingCategory",
                data.defaultSpendingCategoryId,
              );
      await assertAssignableSpendingCategory(tx, defaultSpendingCategoryId);
      let reclassifies = false;
      if (
        data.spendingProfile !== undefined ||
        defaultSpendingCategoryId !== undefined
      ) {
        const [current] = await tx
          .select({
            profile: vendor.spendingProfile,
            target: vendor.defaultSpendingCategoryId,
          })
          .from(vendor)
          .where(and(eq(vendor.id, id), notDeleted(vendor)))
          .limit(1);
        if (!current) throw new Error("Vendor not found");
        if (
          (data.spendingProfile ?? current.profile) !== current.profile ||
          (defaultSpendingCategoryId === undefined
            ? current.target
            : defaultSpendingCategoryId) !== current.target
        ) {
          const affected = await tx.execute(
            sql`SELECT 1 FROM "Expense" e JOIN "Purchase" p ON p.id=e."purchaseId" WHERE ${notDeleted("e")} AND ${notDeleted("p")} AND p."vendorId"=${id}::uuid LIMIT 1`,
            "objects",
          );
          if (affected.length) {
            assertReviewedSpendingClassification(tx, "vendor");
            reclassifies = true;
          }
        }
      }
      const senderBefore =
        data.orderEmailSenders === undefined
          ? undefined
          : (await lockVendorSenderSet(tx, [id], data.orderEmailSenders))[0];
      if (senderBefore?.senders) {
        previousSenders = senderBefore.senders;
      }
      await patchEntityRows(
        tx,
        actor,
        {
          entity: "vendor",
          table: vendor,
          fields: [...entityFieldModels.vendor.audit, "notes"],
        },
        [id],
        { ...data, defaultSpendingCategoryId, name: data.name?.trim() },
      );
      if (data.orderEmailSenders !== undefined) {
        const [current] = await tx
          .select({
            policies: vendor.orderEmailSenderPolicies,
          })
          .from(vendor)
          .where(eq(vendor.id, id));
        if (current) {
          const policies = vendorEmailSenderPolicies.parse(current.policies);
          const previousPolicies = JSON.stringify(policies);
          for (const address of senderBefore?.senders ?? []) {
            const normalized = address.trim().toLowerCase();
            if (!data.orderEmailSenders.includes(normalized))
              policies[normalized] = "excluded";
          }
          for (const address of data.orderEmailSenders)
            policies[address] = "confirmed";
          const policiesChanged = previousPolicies !== JSON.stringify(policies);
          if (policiesChanged) {
            await tx
              .update(vendor)
              .set({ orderEmailSenderPolicies: policies })
              .where(eq(vendor.id, id));
            if (
              JSON.stringify(senderBefore?.senders) ===
              JSON.stringify(data.orderEmailSenders)
            )
              await logAuditEntry(tx, actor, {
                entityKind: "vendor",
                entityId: id,
                action: "update",
                changes: {
                  orderEmailSenders: {
                    from: data.orderEmailSenders,
                    to: data.orderEmailSenders,
                  },
                },
              });
          }
        }
      }
      // A new profile or default reclassifies this Vendor's lines, so it can
      // put a linked Product in a category that forbids one.
      if (reclassifies) await validateProductPolicy(tx, { vendorId: id });
    });

    if (data.orderEmailSenders !== undefined) {
      await wakeSenderRecheck(db, {
        senders: [...previousSenders, ...data.orderEmailSenders],
        vendorIds: [id],
      });
    }
    return readOutput({ entityId: id });
  },
});

/** Row locking serializes logo replacement; shared old images are preserved. */
export const replaceVendorLogo = async (
  db: Database,
  input: {
    id: VendorShortcode;
    expectedWebsite: string;
    image: Omit<typeof image.$inferInsert, "id" | "status" | "shortcode">;
    /** Skip writing when the Vendor already has a logo by transaction time. */
    skipIfPresent?: boolean;
  },
  actor: ActorContext,
  storage: {
    onReadyToCommit: () => void;
    deleteDetachedObjects: (keys: string[]) => Promise<void>;
    beforeWrite?: (tx: Database) => Promise<void>;
  },
): Promise<VendorId> => {
  return withTransaction(db, async (tx) => {
    if (storage.beforeWrite)
      await storage.beforeWrite(databaseForTransaction(tx));
    const entityId = await resolveOrThrow(tx, "vendor", input.id);
    const [before] = await tx
      .select({ website: vendor.website })
      .from(vendor)
      .where(and(eq(vendor.id, entityId), notDeleted(vendor)))
      .for("update");
    if (!before) {
      throw createAppError("VENDOR_NOT_FOUND", `Vendor not found: ${input.id}`);
    }
    if (before.website !== input.expectedWebsite) {
      throw createAppError(
        "VENDOR_STALE",
        "Vendor website changed while its logo was being fetched. Try again.",
      );
    }
    if (input.skipIfPresent) {
      const existing = await singularAttachmentImageIds(tx, [entityId], "logo");
      if (existing.has(entityId)) return entityId;
    }

    const created = await insertWithShortcode(tx, "image", {
      ...input.image,
      status: "UPLOADED",
    });
    const { previousImageId } = await replaceSingularAttachment(
      tx,
      entityId,
      "logo",
      created.id,
    );
    await logAuditEntry(tx, actor, {
      entityKind: "vendor",
      entityId,
      action: "update",
      changes: {
        logoImageId: { from: previousImageId, to: created.shortcode },
      },
    });

    const detachedImageKeys = previousImageId
      ? (await reapUnreferencedImages(tx, [previousImageId])).deletedKeys
      : [];
    if (detachedImageKeys.length)
      await runAfterCommit(tx, () =>
        storage.deleteDetachedObjects(detachedImageKeys),
      );
    storage.onReadyToCommit();
    return entityId;
  });
};

type PlannedVendorOrderChoice =
  VendorMergePreviewOut["orderChoices"][number] & {
    survivorId: PurchaseId;
    deadId: PurchaseId;
  };

type VendorMergePlan = {
  deletedIds: VendorShortcode[];
  repointed: Array<{ id: PurchaseId; vendorId: VendorId }>;
  orderChoices: PlannedVendorOrderChoice[];
  folded: Array<{
    booking: BookingFold;
    sourceConvergence?: DuplicateSourceOrderPlan;
    notes: string | null;
    orderId: string;
  }>;
  carried: { website?: string; notes?: string; logoImageId?: ImageId };
};

/** Plan only the booking folds the member has decided. */
const planVendorMerge = async (
  dbClient: DrizzleTransaction,
  keepId: VendorId,
  losers: VendorId[],
  orderChoices: MergeVendorsInput["orderChoices"],
): Promise<VendorMergePlan> => {
  // Carry vendor-level identity the keeper is missing. Same rule as
  // `foldChargeInto`: fill missing identity fields; preserve both records' notes.
  const [keeperRow] = await dbClient
    .select({ website: vendor.website, notes: vendor.notes })
    .from(vendor)
    .where(eq(vendor.id, keepId))
    .limit(1);
  const loadedLosers = await dbClient
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      website: vendor.website,
      notes: vendor.notes,
    })
    .from(vendor)
    .where(inArray(vendor.id, losers));
  const loserRows = losers.flatMap((id) => {
    const row = loadedLosers.find((candidate) => candidate.id === id);
    return row ? [row] : [];
  });
  const logos = await singularAttachmentImageIds(
    dbClient,
    [keepId, ...losers],
    "logo",
  );
  const deletedIds = loserRows.map((r) =>
    parseShortcodeFor("vendor", r.shortcode),
  );

  const carried: VendorMergePlan["carried"] = {};
  if (keeperRow?.website == null) {
    const found = loserRows.find((r) => r.website != null)?.website;
    if (found != null) carried.website = found;
  }
  const notes = mergeNotes(
    keeperRow?.notes,
    ...loserRows.map((row) => row.notes),
  );
  if (notes !== keeperRow?.notes && notes !== null) carried.notes = notes;
  if (!logos.has(keepId)) {
    const found = loserRows
      .map((row) => logos.get(row.id))
      .find((imageId) => imageId !== undefined);
    if (found !== undefined) carried.logoImageId = found;
  }

  const {
    folded,
    repointed,
    orderChoices: choices,
  } = await planVendorPurchaseFolds(
    databaseForTransaction(dbClient),
    keepId,
    losers,
    orderChoices,
    true,
  );

  return { deletedIds, repointed, folded, carried, orderChoices: choices };
};

async function planVendorPurchaseFolds(
  db: Database,
  keepId: VendorId,
  losers: VendorId[],
  choices: MergeVendorsInput["orderChoices"],
  lock = false,
) {
  const allPurchases = await unwrapDb(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorId: purchase.vendorId,
      vendorAccountId: purchase.vendorAccountId,
      orderId: purchase.orderId,
      notes: purchase.notes,
    })
    .from(purchase)
    .where(
      and(
        inArray(purchase.vendorId, [keepId, ...losers]),
        notDeleted(purchase),
      ),
    );
  const slots = vendorPurchaseFolds(keepId, losers, allPurchases);
  const byId = new Map(allPurchases.map((row) => [row.id, row]));
  const orderChoices: PlannedVendorOrderChoice[] = [];
  const repointed = [...slots.repointed];
  const foldsToPreview = slots.folded.filter((slot) => {
    const survivor = parseShortcodeFor(
      "purchase",
      byId.get(slot.survivorId)!.shortcode,
    );
    const absorbed = parseShortcodeFor(
      "purchase",
      byId.get(slot.deadId)!.shortcode,
    );
    const choice =
      choices?.find(
        (row) => row.survivor === survivor && row.absorbed === absorbed,
      )?.choice ?? null;
    orderChoices.push({
      survivorId: slot.survivorId,
      deadId: slot.deadId,
      survivor,
      absorbed,
      orderId: slot.orderId,
      choice,
    });
    if (choice !== "distinct") return true;
    repointed.push({ id: slot.deadId, vendorId: keepId });
    return false;
  });
  if (
    (choices?.length ?? 0) !==
    orderChoices.filter(({ choice }) => choice).length
  )
    throw createAppError(
      "PURCHASE_MERGE_ORDER_COLLISION",
      "The shared orders changed. Preview this Vendor merge again.",
    );
  const ids = allPurchases.map((row) => row.id);
  const foldIds = [
    ...new Set(
      foldsToPreview.flatMap(({ survivorId, deadId }) => [survivorId, deadId]),
    ),
  ];
  const bookings = await readPurchaseBookings(db, ids, foldIds);
  const accountIds = [
    ...new Set(
      foldsToPreview.flatMap(({ deadId, survivorId }) => {
        const donor = byId.get(deadId)!.vendorAccountId;
        const keeper = byId.get(survivorId)!.vendorAccountId;
        return donor === null
          ? []
          : keeper === null
            ? [donor]
            : [donor, keeper];
      }),
    ),
  ];
  const accountQuery = unwrapDb(db)
    .select({
      id: vendorAccount.id,
      vendorId: vendorAccount.vendorId,
      ledgerPartyId: vendorAccount.ledgerPartyId,
    })
    .from(vendorAccount)
    .where(
      and(inArray(vendorAccount.id, accountIds), notDeleted(vendorAccount)),
    )
    .orderBy(vendorAccount.createdAt);
  const accounts = new Map(
    (accountIds.length
      ? lock
        ? await accountQuery.for("update")
        : await accountQuery
      : []
    ).map((row) => [row.id, row]),
  );
  const current = new Map(bookings);
  const folded: VendorMergePlan["folded"] = [];
  for (const slot of foldsToPreview) {
    const survivor = current.get(slot.survivorId);
    const absorbed = current.get(slot.deadId);
    if (!survivor || !absorbed)
      throw new Error("Purchase fold requires two live records");
    const booking = planFold(survivor, absorbed);
    const entry: VendorMergePlan["folded"][number] = {
      booking,
      notes: slot.notes,
      orderId: slot.orderId,
    };
    folded.push(entry);
    const donor = byId.get(slot.deadId)!;
    if (donor.vendorAccountId) {
      const keeper = byId.get(slot.survivorId)!;
      const donorAccount = accounts.get(donor.vendorAccountId);
      const keeperAccount = keeper.vendorAccountId
        ? accounts.get(keeper.vendorAccountId)
        : undefined;
      // The Purchase fold keeps the survivor's assignment. A donor assignment
      // survives only if both live accounts will fold into the same party's account.
      if (
        !donorAccount ||
        !keeperAccount ||
        donorAccount.vendorId !== donor.vendorId ||
        keeperAccount.vendorId !== keeper.vendorId ||
        donorAccount.ledgerPartyId !== keeperAccount.ledgerPartyId
      ) {
        entry.booking = {
          survivor,
          absorbed,
          rule: "c",
          reasons: [
            ...(booking.rule === "c" ? booking.reasons : []),
            "The fold would discard the absorbed Purchase's recorded Vendor Account assignment. Review both Purchases' accounts before folding.",
          ],
        };
        continue;
      }
    }
    if (booking.rule !== "c") current.set(slot.survivorId, booking.after);
    if (
      booking.rule !== "c" ||
      !booking.reasons.some((reason) =>
        reason.endsWith(`${receiptLineBlocker}.`),
      )
    )
      continue;
    // Rebinding reads the original Purchase scopes. A slot with multiple donors
    // needs a plan for their combined evidence rather than independent rebindings.
    if (
      foldsToPreview.filter(({ survivorId }) => survivorId === slot.survivorId)
        .length !== 1
    ) {
      booking.reasons.push(
        "Accepted source convergence requires a pair of Purchases.",
      );
      continue;
    }
    if (
      !booking.absorbed.lines.some((line) =>
        line.retirementBlockers.includes(receiptLineBlocker),
      )
    )
      continue;
    try {
      const source = await planDuplicateSourceOrder(
        db,
        slot.survivorId,
        slot.deadId,
        lock,
        [keepId, ...losers],
      );
      const bindings = new Map(
        source.pairs.map(({ from, to }) => [from.id, to.id]),
      );
      const unbound = booking.absorbed.lines.filter(
        (line) =>
          line.retirementBlockers.includes(receiptLineBlocker) &&
          !source.movedBindings.some((binding) => binding.from === line.id),
      );
      if (unbound.length) {
        booking.reasons.push(
          ...unbound.map(
            (line) => `${line.shortcode} has no accepted line binding to move.`,
          ),
        );
        continue;
      }
      const converged = planFold(booking.survivor, booking.absorbed, bindings);
      entry.booking = converged;
      if (converged.rule !== "c") entry.sourceConvergence = source;
    } catch (error) {
      if (
        !(error instanceof AppError) ||
        ![
          "PURCHASE_SOURCE_CONVERGENCE_REFUSED",
          "PURCHASE_MERGE_VENDOR_MISMATCH",
          "PURCHASE_MERGE_ORDER_COLLISION",
        ].includes(error.reason)
      )
        throw error;
      booking.reasons.push(error.message);
    }
  }
  return { allPurchases, bookings, folded, repointed, orderChoices };
}

const DISTINCT_VENDOR_MERGE_BLOCKER =
  "These Vendors were marked distinct. A member must answer Same Vendor before merging.";
const SYSTEM_BRAND_MERGE_BLOCKER =
  "System Generic / Unbranded Brand cannot be merged.";

async function readVendorMergeIdentityBlockers(
  db: Database | DrizzleTransaction,
  targets: readonly VendorId[],
): Promise<string[]> {
  const blockers: string[] = [];
  const distinct = await readDistinctVendorPairs(db);
  if (
    targets.some((left, index) =>
      targets
        .slice(index + 1)
        .some((right) => distinct.has(vendorPair(left, right).join("|"))),
    )
  ) {
    blockers.push(DISTINCT_VENDOR_MERGE_BLOCKER);
  }
  const designated = await unwrapDb(db)
    .select({ id: vendor.id })
    .from(vendor)
    .where(and(inArray(vendor.id, targets), isNotNull(vendor.systemKey)));
  if (designated.length) {
    blockers.push(SYSTEM_BRAND_MERGE_BLOCKER);
  }
  return blockers;
}

export async function previewVendorMerge(
  db: Database,
  input: MergeVendorsInput,
): Promise<VendorMergePreviewOut> {
  return withTransactionDatabase(
    db,
    async (snapshot) => {
      const { keepId, loserIds } = await resolveMergeTargets(snapshot, {
        entity: "vendor",
        ...input,
      });
      const identityBlockers = await readVendorMergeIdentityBlockers(snapshot, [
        keepId,
        ...loserIds,
      ]);
      const { allPurchases, bookings, folded, orderChoices } =
        await planVendorPurchaseFolds(
          snapshot,
          keepId,
          loserIds,
          input.orderChoices,
        );
      const wireOrderChoices: VendorMergePreviewOut["orderChoices"] =
        orderChoices.map(({ survivor, absorbed, orderId, choice }) => ({
          survivor,
          absorbed,
          orderId,
          choice,
        }));
      const blockers = [
        ...identityBlockers,
        ...bookingFoldBlockers(folded.map((fold) => fold.booking)),
      ];
      for (const row of wireOrderChoices)
        if (!row.choice)
          blockers.push(
            `Choose whether ${row.survivor} and ${row.absorbed} are the same order. Use Cubby on the web or supply orderChoices over MCP.`,
          );
      const spend = new Map<VendorId, bigint>();
      for (const { id, vendorId } of allPurchases) {
        const booking = bookings.get(id);
        if (booking)
          spend.set(
            vendorId,
            (spend.get(vendorId) ?? 0n) + incurredSum(booking.lines),
          );
      }
      const dollars = (minor: bigint) => Number(minor) / 100;
      const vendorCodes = await unwrapDb(snapshot)
        .select({ id: vendor.id, code: vendor.shortcode })
        .from(vendor)
        .where(
          and(inArray(vendor.id, [keepId, ...loserIds]), notDeleted(vendor)),
        );
      const codeById = new Map(vendorCodes.map(({ id, code }) => [id, code]));
      const spendBefore = [keepId, ...loserIds].map((id) => {
        const code = codeById.get(id);
        if (!code)
          throw new Error("The Vendor disappeared from the merge snapshot.");
        return { vendorId: code, spend: dollars(spend.get(id) ?? 0n) };
      });
      const combinedSpend = [...spend.values()].reduce(
        (total, value) => total + value,
        0n,
      );
      const retiredSpend = folded.reduce(
        (total, { booking }) =>
          booking.rule === "c"
            ? total
            : total +
              incurredSum(booking.survivor.lines) +
              incurredSum(booking.absorbed.lines) -
              incurredSum(booking.after.lines),
        0n,
      );
      const describe = (booking: BookingFold["survivor"]) => ({
        purchaseId: booking.shortcode,
        lineCount: booking.lines.length,
        signedSum: dollars(bookingSum(booking.lines)),
        statedTotal:
          booking.statedTotal === null ? null : dollars(booking.statedTotal),
        allocations: booking.allocations.map(
          ({ transactionId, amountMinor }) => ({
            transactionId,
            amount: dollars(amountMinor),
          }),
        ),
      });
      return {
        keepId: input.keepId,
        orderChoices: wireOrderChoices,
        notice:
          "Drift proposals can appear or clear between preview and commit. The commit re-checks the merge.",
        folds: folded.map(({ orderId, booking, sourceConvergence }) => ({
          orderId,
          survivor: describe(booking.survivor),
          absorbed: describe(booking.absorbed),
          ...(booking.rule === "c"
            ? {
                rule: booking.rule,
                mechanism: "blocked" as const,
                after: null,
                reasons: booking.reasons,
              }
            : {
                rule: booking.rule,
                mechanism: sourceConvergence
                  ? ("source_convergence" as const)
                  : booking.rule === "a"
                    ? ("keep_booked_lines" as const)
                    : ("carry_duplicate_lines" as const),
                preservedInheritance: booking.preservedInheritance,
                acceptedSourceMoves:
                  sourceConvergence?.duplicateSources.map(({ id }) => ({
                    sourceOrderId: id,
                    lines: sourceConvergence.movedBindings
                      .filter((row) => row.sourceOrderId === id)
                      .map(({ lineIndex, fromCode, toCode }) => ({
                        lineIndex,
                        fromExpenseId: fromCode,
                        toExpenseId: toCode,
                      })),
                  })) ?? [],
                after: describe(booking.after),
                retiredExpenses: [
                  ...new Set(booking.carries.map(({ from }) => from.shortcode)),
                ].map((expenseId) => ({
                  expenseId,
                  carriedTo: booking.carries
                    .filter(({ from }) => from.shortcode === expenseId)
                    .map(({ to, values, shares, vetoes }) => ({
                      expenseId: to.shortcode,
                      fields: [
                        ...Object.keys(values),
                        ...new Set(
                          shares.map(({ role }) =>
                            role === "funder" ? "funders" : "beneficiaries",
                          ),
                        ),
                        ...vetoes.map(({ field }) => `veto:${field}`),
                      ],
                    }))
                    .filter(({ fields }) => fields.length > 0),
                })),
              }),
        })),
        blockers,
        spendBefore,
        spendAfter: blockers.length
          ? spendBefore
          : [
              {
                vendorId: input.keepId,
                spend: dollars(combinedSpend - retiredSpend),
              },
            ],
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * Folds same-order charges before repointing vendors. Null order IDs never
 * collide; the keeper's existing charge wins each non-null order slot.
 */
export const mergeVendors = async (
  db: Database,
  input: MergeVendorsInput,
  actor: ActorContext,
): Promise<{
  vendor: RawVendorOut;
  mergeSummary: VendorMergeSummaryOut;
  receiptId: string;
}> => {
  const { keepId, loserIds: losers } = await resolveMergeTargets(db, {
    entity: "vendor",
    keepId: input.keepId,
    mergeIds: input.mergeIds,
  });

  const { receiptId, value: planSummary } = await withMoneyLockTransaction(
    db,
    async (tx) =>
      withWriteReceipt(
        tx,
        {
          entityKind: "vendor",
          survivorId: keepId,
          donorIds: losers,
          actor,
        },
        () =>
          withInTransactionForeignPurchaseFx(
            databaseForTransaction(tx),
            actor,
            async () => {
              // Take the Shipment lock before taking row locks on Vendor or
              // Purchase rows so carrier repoints cannot invert lock order with
              // concurrent Shipment writes referencing those Vendors.
              await lockShipmentWrites(tx);
              const targets = [keepId, ...losers];
              const distinct = await readDistinctVendorPairs(tx);
              if (
                targets.some((left, index) =>
                  targets
                    .slice(index + 1)
                    .some((right) =>
                      distinct.has(vendorPair(left, right).join("|")),
                    ),
                )
              )
                throw createAppError(
                  "CONSTRAINT_VIOLATION",
                  DISTINCT_VENDOR_MERGE_BLOCKER,
                );
              await lockVendorSenderSet(tx, targets);
              await lockAndValidateForDelete(tx, vendor, targets, "Vendor");
              const designated = await tx
                .select({ id: vendor.id })
                .from(vendor)
                .where(
                  and(inArray(vendor.id, targets), isNotNull(vendor.systemKey)),
                );
              if (designated.length)
                throw createAppError(
                  "CONSTRAINT_VIOLATION",
                  SYSTEM_BRAND_MERGE_BLOCKER,
                );

              // The fold plan replaces notes; lock their rows before taking that snapshot.
              await tx
                .select({ id: purchase.id })
                .from(purchase)
                .where(
                  and(
                    inArray(purchase.vendorId, targets),
                    notDeleted(purchase),
                  ),
                )
                .orderBy(purchase.id)
                .for("update");
              const plan = await planVendorMerge(
                tx,
                keepId,
                losers,
                input.orderChoices,
              );
              if (plan.orderChoices.some(({ choice }) => choice === null))
                throw createAppError(
                  "PURCHASE_MERGE_ORDER_COLLISION",
                  "Review the shared orders in Cubby on the web, or supply orderChoices over MCP.",
                );
              assertBookingFolds(plan.folded.map((fold) => fold.booking));
              if (plan.orderChoices.length) {
                await recordDecisions(
                  databaseForTransaction(tx),
                  actor,
                  plan.orderChoices.map(({ survivorId, deadId, choice }) => {
                    if (!choice)
                      throw new Error("Shared order has no reviewed choice");
                    return {
                      channel: "identity" as const,
                      kind: choice,
                      subject: recordSubject("purchase", survivorId),
                      field: recordSubject("purchase", deadId),
                    };
                  }),
                );
              }

              const named = await tx
                .select()
                .from(vendor)
                .where(inArray(vendor.id, targets));
              const keeperNamed = named.find(({ id }) => id === keepId);
              if (!keeperNamed) {
                throw new Error("The keeper Vendor disappeared after locking.");
              }
              const donorRows = named.filter(({ id }) => id !== keepId);
              const { logoImageId: carriedLogo, ...carried } = plan.carried;
              // A carried `fields` column is the merging member's decision.
              const carriedFields = holdFieldsValues("vendor", carried);
              const carriedColumns = carriedFields.values;
              if (Object.keys(carriedColumns).length > 0) {
                await tx
                  .update(vendor)
                  .set(carriedColumns)
                  .where(eq(vendor.id, keepId));
                await carriedFields.settle(tx, actor, keepId, keeperNamed);
              }
              // The losers' names stay Vendor aliases so imports keep finding the keeper.
              let aliasChange: { from: string[]; to: string[] } | undefined;
              // Mail discovery and browser imports find the keeper by the losers'
              // senders and domains too.
              const unionChanges: Partial<
                Record<
                  "orderEmailSenders" | "browserDomains",
                  { from: string[]; to: string[] }
                >
              > = {};
              const policies = vendorEmailSenderPolicies.parse(
                keeperNamed.orderEmailSenderPolicies,
              );
              for (const address of keeperNamed.orderEmailSenders)
                policies[address] ??= "confirmed";
              for (const other of donorRows) {
                const otherPolicies = vendorEmailSenderPolicies.parse(
                  other.orderEmailSenderPolicies,
                );
                for (const [address, policy] of Object.entries(otherPolicies))
                  if (
                    policies[address] === undefined ||
                    (policies[address] === "learned" && policy !== "learned")
                  )
                    policies[address] = policy;
                for (const address of other.orderEmailSenders)
                  if (
                    policies[address] === undefined ||
                    (policies[address] === "learned" &&
                      otherPolicies[address] === undefined)
                  )
                    policies[address] = "confirmed";
              }
              await tx
                .update(vendor)
                .set({ orderEmailSenderPolicies: policies })
                .where(eq(vendor.id, keepId));
              for (const key of [
                "orderEmailSenders",
                "browserDomains",
              ] as const) {
                const union = uniqBy(
                  [
                    ...keeperNamed[key],
                    ...donorRows.flatMap((row) => row[key]),
                  ],
                  (value) => value.toLowerCase(),
                ).filter(
                  (value) =>
                    key !== "orderEmailSenders" ||
                    policies[value] !== "excluded",
                );
                if (JSON.stringify(union) !== JSON.stringify(keeperNamed[key]))
                  unionChanges[key] = { from: keeperNamed[key], to: union };
              }
              if (unionChanges.orderEmailSenders || unionChanges.browserDomains)
                await tx
                  .update(vendor)
                  .set({
                    orderEmailSenders: unionChanges.orderEmailSenders?.to,
                    browserDomains: unionChanges.browserDomains?.to,
                  })
                  .where(eq(vendor.id, keepId));

              const seen = new Set([keeperNamed.name.toLowerCase()]);
              const aliases = [
                ...keeperNamed.aliases,
                ...donorRows.flatMap((row) => [row.name, ...row.aliases]),
              ].filter((alias) => {
                const key = alias.toLowerCase();
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
              });
              if (
                JSON.stringify(aliases) !== JSON.stringify(keeperNamed.aliases)
              ) {
                await tx
                  .update(vendor)
                  .set({ aliases })
                  .where(eq(vendor.id, keepId));
                aliasChange = { from: keeperNamed.aliases, to: aliases };
              }

              let accountFold = { moved: 0, folded: 0 };
              await applyMergePolicy(tx, {
                entity: "vendor",
                keepId,
                loserIds: losers,
                liveOnly: true,
                overrides: {
                  ...(
                    await DECLARED_EDGE_MERGE_HOOKS.vendor({
                      tx,
                      keepId,
                      losers,
                      actor,
                      plan,
                      carriedLogo,
                      onAccountFold: (value) => {
                        accountFold = value;
                      },
                    })
                  ).overrides,
                  "Product.brandId": async (innerTx) => {
                    const movedProducts = await repointEdge(
                      innerTx,
                      "vendor",
                      "Product.brandId",
                      { from: losers, to: keepId, liveOnly: true },
                    );
                    if (movedProducts.length)
                      await refreshRepointedBrandProducts(
                        innerTx,
                        movedProducts,
                      );
                  },
                },
              });

              await repointShipmentCarrierReferences(tx, keepId, losers, actor);

              type VendorMergeSurvivorChanges = {
                mergedFrom: { from: null; to: VendorId[] };
                carriedOver?: { from: null; to: VendorMergePlan["carried"] };
                foldedCharges?: { from: null; to: PurchaseId[] };
                aliases?: { from: string[]; to: string[] };
                orderEmailSenders?: { from: string[]; to: string[] };
                browserDomains?: { from: string[]; to: string[] };
              };
              const survivorChanges: VendorMergeSurvivorChanges = {
                mergedFrom: { from: null, to: losers },
              };
              if (aliasChange) survivorChanges.aliases = aliasChange;
              Object.assign(survivorChanges, unionChanges);
              if (Object.keys(plan.carried).length > 0) {
                survivorChanges.carriedOver = { from: null, to: plan.carried };
              }
              if (plan.folded.length > 0) {
                survivorChanges.foldedCharges = {
                  from: null,
                  to: plan.folded.map((entry) => entry.booking.absorbed.id),
                };
              }

              const { removed } = await finalizeMerge(tx, {
                entity: "vendor",
                table: vendor,
                keepId,
                loserIds: losers,
                removal: "soft",
                actor,
                survivorChanges,
              });
              await recordDecisions(
                databaseForTransaction(tx),
                actor,
                losers.map((loser) => {
                  const [subject, field] = vendorPair(keepId, loser);
                  return {
                    channel: "identity" as const,
                    kind: "same" as const,
                    subject,
                    field,
                  };
                }),
              );
              await rekeyMergedVendorOrders(tx, keepId, losers);
              for (const { booking, sourceConvergence } of plan.folded)
                if (sourceConvergence && booking.rule !== "c") {
                  await verifyDuplicateSourceOrder(
                    databaseForTransaction(tx),
                    sourceConvergence,
                    actor,
                    true,
                  );
                  const bookings = await readPurchaseBookings(
                    tx,
                    [booking.survivor.id],
                    [],
                  );
                  const settled = bookings.get(
                    booking.survivor.id,
                  )?.allocations;
                  if (
                    !settled ||
                    settled.length !== booking.after.allocations.length ||
                    booking.after.allocations.some(
                      (expected) =>
                        !settled.some(
                          (actual) =>
                            actual.transactionId === expected.transactionId &&
                            actual.amountMinor === expected.amountMinor,
                        ),
                    )
                  )
                    throw createAppError(
                      "CONSTRAINT_VIOLATION",
                      "Source convergence changed the planned bank allocations.",
                    );
                }

              const summary: Omit<VendorMergeSummaryOut, "keepId"> = {
                deletedIds: plan.deletedIds,
                merged: removed,
                purchasesRepointed: plan.repointed.length,
                purchasesFolded: plan.folded.length,
                vendorAccountsMoved: accountFold.moved,
                vendorAccountsFolded: accountFold.folded,
                carriedFields: Object.keys(plan.carried),
              };
              return summary;
            },
          ),
      ),
  );

  const output = await readVendorById(db, keepId);
  return {
    vendor: output,
    mergeSummary: { keepId: output.id, ...planSummary },
    receiptId,
  };
};

interface VendorMergeEdgeContext {
  tx: DrizzleTransaction;
  keepId: VendorId;
  losers: VendorId[];
  actor: ActorContext;
  plan: VendorMergePlan;
  carriedLogo: ImageId | undefined;
  onAccountFold: (result: { moved: number; folded: number }) => void;
}
export const vendorMergeEdgeHandlers = (context: VendorMergeEdgeContext) => {
  const { tx, keepId, losers, actor, plan, carriedLogo, onAccountFold } =
    context;
  return {
    foldPurchases: async () => {
      for (const { booking, notes, sourceConvergence } of plan.folded) {
        if (booking.rule === "c") continue;
        if (sourceConvergence) {
          await recordDecisions(
            databaseForTransaction(tx),
            actor,
            sourceConvergence.decisions,
          );
        }
        await foldChargeInto(
          tx,
          booking.absorbed.id,
          booking.survivor.id,
          actor,
          {
            notes,
            lineCarries: booking.carries,
            carriedDefaults: booking.carriedDefaults,
          },
        );
      }
      // Everything still live moves to the keeper. The doomed charges are
      // already soft-deleted, so `liveOnly` keeps this from re-introducing
      // the collision the fold just resolved.
      const moved = await repointEdge(tx, "vendor", "Purchase.vendorId", {
        from: losers,
        to: keepId,
        liveOnly: true,
      });
      // The keeper's food context and default now classify these lines.
      await validateProductPolicy(tx, { vendorId: keepId });
      await refreshRepointedPurchases(tx, moved);
    },
    moveIdentifierSources: () =>
      repointVendorIdentifierSources(tx, { keepId, loserIds: losers }),
    foldColors: () => foldBrandColors(tx, { keepId, losers, actor }),
    foldAccounts: async () => {
      onAccountFold(
        await foldVendorAccountsInto(tx, {
          keepVendorId: keepId,
          loserVendorIds: losers,
          actor,
        }),
      );
    },
    carryLogo: async () => {
      const rows = await tx
        .select()
        .from(entityAttachment)
        .where(
          and(
            inArray(entityAttachment.entityId, [keepId, ...losers]),
            eq(entityAttachment.entityKind, "vendor"),
            notDeleted(entityAttachment),
          ),
        )
        .orderBy(entityAttachment.createdAt, entityAttachment.id)
        .for("update");
      const kept = rows.filter((row) => row.entityId === keepId);
      const imageOwners = new Map(kept.map((row) => [row.imageId, row.id]));
      const keys = new Set(
        kept.map((row) => row.idempotencyKey).filter(Boolean),
      );
      for (const row of rows.filter((row) => row.entityId !== keepId)) {
        const existing = imageOwners.get(row.imageId);
        if (existing) {
          await tx
            .update(entityAttachment)
            .set({ deletedAt: new Date() })
            .where(eq(entityAttachment.id, row.id));
          if (row.imageId === carriedLogo)
            await tx
              .update(entityAttachment)
              .set({ role: "logo" })
              .where(eq(entityAttachment.id, existing));
          continue;
        }
        const idempotencyKey = keys.has(row.idempotencyKey)
          ? null
          : row.idempotencyKey;
        if (idempotencyKey) keys.add(idempotencyKey);
        await tx
          .update(entityAttachment)
          .set({
            entityId: keepId,
            idempotencyKey,
            role: row.imageId === carriedLogo ? "logo" : "attachment",
          })
          .where(eq(entityAttachment.id, row.id));
        imageOwners.set(row.imageId, row.id);
      }
    },
  };
};
