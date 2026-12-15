import {
  BROWSER_BACKGROUND_DAILY_CAP,
  BROWSER_MEDIA_CONTENT_TYPES,
  BROWSER_MEDIA_MAX_BYTES,
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  browserCoordinationStatus,
  browserTaskFailureReason,
  browserTaskKind,
  type BrowserCoordinationStatus,
  type BrowserTaskFailureReason,
  type BrowserTaskKind,
} from "@cubby/schemas/browser-companion";
import {
  browserCommandKind,
  browserCommandStatus,
  browserRepairProposalStatus,
  type BrowserCommandKind,
  type BrowserCommandObservation,
  type BrowserCommandStatus,
  type BrowserRepairApplySummary,
  type BrowserRepairProposalPayload,
  type BrowserRepairProposalStatus,
} from "@cubby/schemas/browser-repair";
import type {
  LedgerPartyId,
  ProductId,
  PurchaseId,
  RunId,
  UserId,
  VendorAccountId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { getTableName, sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { user } from "~/server/db/auth.schema";
import { pkUuid } from "~/server/db/schema-primitives";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import {
  ledgerParty,
  purchase,
  run,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";
import {
  product,
  vendor,
} from "~/server/generated/identity-storage-tables.gen";

const fk = (table: string, column: string, target: string) =>
  [table, column, target, "id", "fk"].join("_").slice(0, 63);

const defaults = DEFAULT_BROWSER_COMPANION_SETTINGS;

/**
 * One revocable Browser Companion key per member Chrome installation. Only
 * the token's SHA-256 is stored. The member party is re-read on every call, so
 * a login that no longer holds the party stops the grant without a separate
 * revocation; the VendorAccount is resolved per capture from the page.
 */
export const browserCompanionGrant = pgTable(
  "BrowserCompanionGrant",
  {
    id: pkUuid(),
    userId: text("userId").notNull().$type<UserId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    deviceLabel: text("deviceLabel").notNull(),
    extensionVersion: text("extensionVersion"),
    tokenHash: text("tokenHash").notNull(),
    /** Host permission patterns Chrome reported on its last heartbeat. */
    grantedOrigins: jsonb("grantedOrigins")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    revokedAt: timestamp("revokedAt", { mode: "date" }),
    lastSeenAt: timestamp("lastSeenAt", { mode: "date" }),
    lastCaptureAt: timestamp("lastCaptureAt", { mode: "date" }),
    captureCount: integer("captureCount").notNull().default(0),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("BrowserCompanionGrant", "userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "BrowserCompanionGrant",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("BrowserCompanionGrant_tokenHash_key").on(table.tokenHash),
    index("BrowserCompanionGrant_userId_idx").on(table.userId),
    index("BrowserCompanionGrant_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "BrowserCompanionGrant_tokenHash_check",
      sql`${table.tokenHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "BrowserCompanionGrant_grantedOrigins_check",
      sql`jsonb_typeof(${table.grantedOrigins}) = 'array'`,
    ),
  ],
);

/**
 * A member's Browser Companion defaults. A missing row reads as the defaults;
 * a VendorAccount's override columns layer on top of these.
 */
export const memberBrowserCompanionSettings = pgTable(
  "MemberBrowserCompanionSettings",
  {
    id: pkUuid(),
    userId: text("userId").notNull().$type<UserId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    passiveOrderCapture: boolean("passiveOrderCapture")
      .notNull()
      .default(defaults.passiveOrderCapture),
    quietOrderListBackfill: boolean("quietOrderListBackfill")
      .notNull()
      .default(defaults.quietOrderListBackfill),
    checkoutBadgeDetection: boolean("checkoutBadgeDetection")
      .notNull()
      .default(defaults.checkoutBadgeDetection),
    livePopupMemory: boolean("livePopupMemory")
      .notNull()
      .default(defaults.livePopupMemory),
    downloadPdfPrompt: boolean("downloadPdfPrompt").notNull().default(true),
    aiReceiptAutoSettle: boolean("aiReceiptAutoSettle")
      .notNull()
      .default(defaults.aiReceiptAutoSettle),
    backgroundProductEnrichment: boolean("backgroundProductEnrichment")
      .notNull()
      .default(defaults.backgroundProductEnrichment),
    backgroundOrderFetch: boolean("backgroundOrderFetch")
      .notNull()
      .default(defaults.backgroundOrderFetch),
    backgroundDailyCap: integer("backgroundDailyCap")
      .notNull()
      .default(defaults.backgroundDailyCap),
    macSignInNotifications: boolean("macSignInNotifications")
      .notNull()
      .default(true),
    approvedDomains: jsonb("approvedDomains")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    deniedDomains: jsonb("deniedDomains")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("MemberBrowserCompanionSettings", "userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "MemberBrowserCompanionSettings",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    uniqueIndex("MemberBrowserCompanionSettings_member_key").on(
      table.userId,
      table.ledgerPartyId,
    ),
    index("MemberBrowserCompanionSettings_ledgerPartyId_idx").on(
      table.ledgerPartyId,
    ),
    check(
      "MemberBrowserCompanionSettings_backgroundDailyCap_check",
      sql`${table.backgroundDailyCap} BETWEEN ${sql.raw(String(BROWSER_BACKGROUND_DAILY_CAP.min))} AND ${sql.raw(String(BROWSER_BACKGROUND_DAILY_CAP.max))}`,
    ),
    check(
      "MemberBrowserCompanionSettings_domains_check",
      sql`jsonb_typeof(${table.approvedDomains}) = 'array' AND jsonb_typeof(${table.deniedDomains}) = 'array'`,
    ),
  ],
);

/**
 * Ephemeral execution state of the background runner: claims, cooldowns and
 * sign-in holds. It copies no order or product data; whether a gap is closed
 * is always read from the canonical Purchase or Product.
 */
export const browserCaptureCoordination = pgTable(
  "BrowserCaptureCoordination",
  {
    id: pkUuid(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorAccountId: uuid("vendorAccountId").$type<VendorAccountId>(),
    targetKind: text("targetKind").notNull().$type<BrowserTaskKind>(),
    targetEntityId: uuid("targetEntityId").notNull(),
    targetKey: text("targetKey").notNull(),
    claimedByGrantId: uuid("claimedByGrantId"),
    /** Unique nonce generated on each claim so late results from prior leases cannot settle a reclaimed command. */
    claimToken: uuid("claimToken"),
    claimExpiresAt: timestamp("claimExpiresAt", { mode: "date" }),
    /** When a browser last took this target. */
    lastClaimedAt: timestamp("lastClaimedAt", { mode: "date" }),
    /**
     * Every page load issued for this target in the last day, kept after the
     * claim is released: the rolling daily cap counts these, so re-issuing
     * the same target counts each time.
     */
    claimHistory: timestamp("claimHistory", { mode: "date" })
      .array()
      .notNull()
      .default(sql`'{}'::timestamp[]`),
    /**
     * What a sign-in hold pauses: `account:<VendorAccount id>` for a target
     * at one of the member's accounts, `domain:<registrable domain>` for an
     * accountless target such as a Product page.
     */
    pauseScopeKey: text("pauseScopeKey").notNull(),
    /**
     * What the live claim issued, revalidated server-side when its clip is
     * written: the host the landed page must be on, the URL it opened and,
     * for an order page, the order number it must show.
     */
    expectedHost: text("expectedHost"),
    expectedUrl: text("expectedUrl"),
    expectedOrderId: text("expectedOrderId"),
    status: text("status")
      .notNull()
      .default("active")
      .$type<BrowserCoordinationStatus>(),
    reason: text("reason").$type<BrowserTaskFailureReason>(),
    notifiedAt: timestamp("notifiedAt", { mode: "date" }),
    cooldownUntil: timestamp("cooldownUntil", { mode: "date" }),
    attemptCount: integer("attemptCount").notNull().default(0),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk(
        "BrowserCaptureCoordination",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk(
        "BrowserCaptureCoordination",
        "vendorAccountId",
        getTableName(vendorAccount),
      ),
      columns: [table.vendorAccountId],
      foreignColumns: [vendorAccount.id],
    }),
    foreignKey({
      name: fk(
        "BrowserCaptureCoordination",
        "claimedByGrantId",
        "BrowserCompanionGrant",
      ),
      columns: [table.claimedByGrantId],
      foreignColumns: [browserCompanionGrant.id],
    }).onDelete("set null"),
    uniqueIndex("BrowserCaptureCoordination_target_key").on(
      table.ledgerPartyId,
      table.targetKind,
      table.targetKey,
    ),
    index("BrowserCaptureCoordination_vendorAccountId_idx").on(
      table.vendorAccountId,
    ),
    index("BrowserCaptureCoordination_claimedByGrantId_idx").on(
      table.claimedByGrantId,
    ),
    index("BrowserCaptureCoordination_needs_human_idx")
      .on(table.ledgerPartyId, table.pauseScopeKey)
      .where(
        sql`${table.status} = ${sqlEnumConstant(browserCoordinationStatus, "needs_human")}`,
      ),
    // One announced sign-in hold per paused scope: a second hold on the same
    // account or domain waits silently behind the first.
    uniqueIndex("BrowserCaptureCoordination_announced_scope_key")
      .on(table.ledgerPartyId, table.pauseScopeKey)
      .where(
        sql`${table.status} = ${sqlEnumConstant(browserCoordinationStatus, "needs_human")} AND ${table.notifiedAt} IS NOT NULL`,
      ),
    check(
      "BrowserCaptureCoordination_pauseScopeKey_check",
      sql`${table.pauseScopeKey} ~ '^(account|domain):.+'`,
    ),
    check(
      "BrowserCaptureCoordination_targetKind_check",
      sql`${table.targetKind} IN (${sqlEnumList(browserTaskKind)})`,
    ),
    check(
      "BrowserCaptureCoordination_status_check",
      sql`${table.status} IN (${sqlEnumList(browserCoordinationStatus)})`,
    ),
    check(
      "BrowserCaptureCoordination_reason_check",
      sql`${table.reason} IS NULL OR ${table.reason} IN (${sqlEnumList(browserTaskFailureReason)})`,
    ),
  ],
);

/**
 * One Browser Companion media upload Cubby presigned, bound to the member and
 * the browser key that asked for it. A clip may attach the staged file only
 * while it is this member's, from this key, and unconsumed; attaching consumes
 * it, so a staged key is never attached twice or by another member.
 */
export const browserMediaReservation = pgTable(
  "BrowserMediaReservation",
  {
    id: pkUuid(),
    /** The staged PENDING Image row; it is hard-deleted once attached. */
    imageId: uuid("imageId").notNull(),
    userId: text("userId").notNull().$type<UserId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    grantId: uuid("grantId").notNull(),
    contentType: text("contentType").notNull(),
    byteLength: integer("byteLength").notNull(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    consumedAt: timestamp("consumedAt", { mode: "date" }),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("BrowserMediaReservation", "userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "BrowserMediaReservation",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk("BrowserMediaReservation", "grantId", "BrowserCompanionGrant"),
      columns: [table.grantId],
      foreignColumns: [browserCompanionGrant.id],
    }).onDelete("cascade"),
    uniqueIndex("BrowserMediaReservation_imageId_key").on(table.imageId),
    index("BrowserMediaReservation_grantId_idx").on(table.grantId),
    index("BrowserMediaReservation_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "BrowserMediaReservation_contentType_check",
      sql`${table.contentType} IN (${sql.raw(BROWSER_MEDIA_CONTENT_TYPES.map((type) => `'${type}'`).join(", "))})`,
    ),
    check(
      "BrowserMediaReservation_byteLength_check",
      sql`${table.byteLength} BETWEEN 1 AND ${sql.raw(String(BROWSER_MEDIA_MAX_BYTES))}`,
    ),
  ],
);

/**
 * What the Browser Companion verified about one of a member's orders at a
 * Vendor, keyed by its normalized order number (`order:<KEY>`) or, for a page
 * with none, its page key (`page:<hash>`):
 *
 * - `detailUrl`: the HTTPS order detail page the member opened on the
 *   merchant's own origin, so an opaque locator (`/orders/5550001234567` for
 *   order `#501234`) can be found again by popup lookups and background
 *   `order_detail` tasks. Never a signed, tokenized, redirect or tracking URL.
 * - `receiptFingerprint`: a digest of the normalized receipt facts last read,
 *   so a passive revisit of an unchanged order is answered before any AI call.
 *
 * It holds no money: whether the order is captured, itemized or complete is
 * always read from the Purchase and its observations.
 */
/** One staged Product-link proposal for an unlinked order line. */
export type BrowserLineLinkProposal = {
  expenseId: string;
  title: string;
  productUrl: string | null;
  sku: string | null;
  stagedMediaKey: string | null;
  observedAt: string;
};

export const browserOrderLocator = pgTable(
  "BrowserOrderLocator",
  {
    id: pkUuid(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorId: uuid("vendorId").notNull().$type<VendorId>(),
    orderKey: text("orderKey").notNull(),
    /** The order number as printed, canonical form; null for a page key. */
    orderId: text("orderId"),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    detailUrl: text("detailUrl"),
    verifiedAt: timestamp("verifiedAt", { mode: "date" }),
    receiptFingerprint: text("receiptFingerprint"),
    fingerprintedAt: timestamp("fingerprintedAt", { mode: "date" }),
    /**
     * Staged, nonfinancial Product-link proposals for the order's item lines
     * that have no Product yet: the browser-observed listing URL (and staged
     * thumbnail key) of the one row paired to each line. Advisory only: no
     * Expense, Purchase, allocation or settlement is ever written from them.
     */
    lineLinkProposals: jsonb("lineLinkProposals")
      .$type<BrowserLineLinkProposal[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk(
        "BrowserOrderLocator",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk("BrowserOrderLocator", "vendorId", getTableName(vendor)),
      columns: [table.vendorId],
      foreignColumns: [vendor.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk("BrowserOrderLocator", "purchaseId", getTableName(purchase)),
      columns: [table.purchaseId],
      foreignColumns: [purchase.id],
    }).onDelete("set null"),
    uniqueIndex("BrowserOrderLocator_order_key").on(
      table.ledgerPartyId,
      table.vendorId,
      table.orderKey,
    ),
    index("BrowserOrderLocator_detailUrl_idx").on(
      table.ledgerPartyId,
      table.detailUrl,
    ),
    index("BrowserOrderLocator_vendorId_idx").on(table.vendorId),
    index("BrowserOrderLocator_purchaseId_idx").on(table.purchaseId),
    check(
      "BrowserOrderLocator_orderKey_check",
      sql`${table.orderKey} ~ '^(order|page):.+'`,
    ),
    check(
      "BrowserOrderLocator_lineLinkProposals_check",
      sql`jsonb_typeof(${table.lineLinkProposals}) = 'array'`,
    ),
    check(
      "BrowserOrderLocator_detailUrl_check",
      sql`${table.detailUrl} IS NULL OR (${table.detailUrl} LIKE 'https://%' AND ${table.verifiedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * A Product listing URL the member's browser read literally from an order
 * row at a Vendor (never built or model-invented), with the row's SKU when
 * printed. Background enrichment opens these only on approved stores.
 */
export const browserProductEvidence = pgTable(
  "BrowserProductEvidence",
  {
    id: pkUuid(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    vendorId: uuid("vendorId").notNull().$type<VendorId>(),
    productId: uuid("productId").notNull().$type<ProductId>(),
    url: text("url").notNull(),
    sku: text("sku"),
    observedAt: timestamp("observedAt", { mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk(
        "BrowserProductEvidence",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk("BrowserProductEvidence", "vendorId", getTableName(vendor)),
      columns: [table.vendorId],
      foreignColumns: [vendor.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk("BrowserProductEvidence", "productId", getTableName(product)),
      columns: [table.productId],
      foreignColumns: [product.id],
    }).onDelete("cascade"),
    uniqueIndex("BrowserProductEvidence_member_product_url_key").on(
      table.ledgerPartyId,
      table.productId,
      table.url,
    ),
    index("BrowserProductEvidence_vendor_sku_idx").on(
      table.vendorId,
      table.sku,
    ),
    index("BrowserProductEvidence_url_idx").on(table.url),
    index("BrowserProductEvidence_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "BrowserProductEvidence_url_check",
      sql`${table.url} LIKE 'https://%'`,
    ),
  ],
);

/**
 * One leased browser command issued by a Pi durable Run (`purchase_repair`)
 * and claimed/executed by a member's connected Chrome Browser Companion.
 * Results wake the parked Pi tool through `PurchaseImportRunAgentHost` under
 * the Run's next admitted Pass claim.
 */
export const browserAgentCommand = pgTable(
  "BrowserAgentCommand",
  {
    id: pkUuid(),
    runId: uuid("runId").notNull().$type<RunId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    userId: text("userId").notNull().$type<UserId>(),
    generation: text("generation").notNull(),
    piTaskId: text("piTaskId").notNull(),
    kind: text("kind").notNull().$type<BrowserCommandKind>(),
    url: text("url").notNull(),
    expectedHost: text("expectedHost").notNull(),
    sectionHint: text("sectionHint"),
    status: text("status")
      .notNull()
      .default("pending")
      .$type<BrowserCommandStatus>(),
    claimedByGrantId: uuid("claimedByGrantId"),
    /** Unique nonce generated on each claim so late results from prior leases cannot settle a reclaimed command. */
    claimToken: uuid("claimToken"),
    claimExpiresAt: timestamp("claimExpiresAt", { mode: "date" }),
    expiresAt: timestamp("expiresAt", { mode: "date" }).notNull(),
    observation: jsonb("observation").$type<BrowserCommandObservation | null>(),
    errorCode: text("errorCode"),
    errorMessage: text("errorMessage"),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
    completedAt: timestamp("completedAt", { mode: "date" }),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("BrowserAgentCommand", "runId", getTableName(run)),
      columns: [table.runId],
      foreignColumns: [run.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "BrowserAgentCommand",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk("BrowserAgentCommand", "userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "BrowserAgentCommand",
        "claimedByGrantId",
        "BrowserCompanionGrant",
      ),
      columns: [table.claimedByGrantId],
      foreignColumns: [browserCompanionGrant.id],
    }).onDelete("set null"),
    index("BrowserAgentCommand_member_status_idx").on(
      table.ledgerPartyId,
      table.status,
      table.expiresAt,
    ),
    index("BrowserAgentCommand_runId_idx").on(table.runId),
    index("BrowserAgentCommand_claimedByGrantId_idx").on(
      table.claimedByGrantId,
    ),
    check(
      "BrowserAgentCommand_kind_check",
      sql`${table.kind} IN (${sqlEnumList(browserCommandKind)})`,
    ),
    check(
      "BrowserAgentCommand_status_check",
      sql`${table.status} IN (${sqlEnumList(browserCommandStatus)})`,
    ),
    check("BrowserAgentCommand_url_check", sql`${table.url} LIKE 'https://%'`),
  ],
);

/**
 * One evidence-cited repair proposal produced by a `purchase_repair` Pi Run
 * for a single frozen target Purchase. Member approval binds to the exact
 * `proposalHash` and `approvedActionIds`, and the apply step executes only
 * those approved actions inside Cubby's validated writers.
 */
export const browserRepairProposal = pgTable(
  "BrowserRepairProposal",
  {
    id: pkUuid(),
    runId: uuid("runId").notNull().$type<RunId>(),
    purchaseId: uuid("purchaseId").$type<PurchaseId>(),
    vendorAccountId: uuid("vendorAccountId").$type<VendorAccountId>(),
    productId: uuid("productId").$type<ProductId>(),
    ledgerPartyId: uuid("ledgerPartyId").notNull().$type<LedgerPartyId>(),
    userId: text("userId").notNull().$type<UserId>(),
    generation: text("generation").notNull(),
    piTaskId: text("piTaskId").notNull(),
    status: text("status")
      .notNull()
      .default("proposed")
      .$type<BrowserRepairProposalStatus>(),
    proposal: jsonb("proposal").$type<BrowserRepairProposalPayload>().notNull(),
    proposalHash: text("proposalHash").notNull(),
    /** Canonical SHA-256 binding proposalHash + generation + purchaseId + sorted approvedActionIds. */
    approvalHash: text("approvalHash"),
    approvedActionIds: jsonb("approvedActionIds").$type<string[] | null>(),
    decisionNote: text("decisionNote"),
    applyOperationId: text("applyOperationId"),
    applyResult: jsonb("applyResult").$type<BrowserRepairApplySummary | null>(),
    createdAt: timestamp("createdAt", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updatedAt", { mode: "date" }).notNull().defaultNow(),
    decidedAt: timestamp("decidedAt", { mode: "date" }),
    appliedAt: timestamp("appliedAt", { mode: "date" }),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: fk("BrowserRepairProposal", "runId", getTableName(run)),
      columns: [table.runId],
      foreignColumns: [run.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk("BrowserRepairProposal", "purchaseId", getTableName(purchase)),
      columns: [table.purchaseId],
      foreignColumns: [purchase.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "BrowserRepairProposal",
        "vendorAccountId",
        getTableName(vendorAccount),
      ),
      columns: [table.vendorAccountId],
      foreignColumns: [vendorAccount.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk("BrowserRepairProposal", "productId", getTableName(product)),
      columns: [table.productId],
      foreignColumns: [product.id],
    }).onDelete("cascade"),
    foreignKey({
      name: fk(
        "BrowserRepairProposal",
        "ledgerPartyId",
        getTableName(ledgerParty),
      ),
      columns: [table.ledgerPartyId],
      foreignColumns: [ledgerParty.id],
    }),
    foreignKey({
      name: fk("BrowserRepairProposal", "userId", getTableName(user)),
      columns: [table.userId],
      foreignColumns: [user.id],
    }).onDelete("cascade"),
    index("BrowserRepairProposal_runId_idx").on(table.runId),
    index("BrowserRepairProposal_purchaseId_idx").on(table.purchaseId),
    index("BrowserRepairProposal_vendorAccountId_idx").on(
      table.vendorAccountId,
    ),
    index("BrowserRepairProposal_productId_idx").on(table.productId),
    index("BrowserRepairProposal_ledgerPartyId_idx").on(table.ledgerPartyId),
    check(
      "BrowserRepairProposal_target_check",
      sql`${table.purchaseId} IS NOT NULL OR ${table.vendorAccountId} IS NOT NULL OR ${table.productId} IS NOT NULL`,
    ),
    check(
      "BrowserRepairProposal_status_check",
      sql`${table.status} IN (${sqlEnumList(browserRepairProposalStatus)})`,
    ),
    check(
      "BrowserRepairProposal_proposalHash_check",
      sql`${table.proposalHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      "BrowserRepairProposal_approvalHash_check",
      sql`${table.approvalHash} IS NULL OR ${table.approvalHash} ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);
