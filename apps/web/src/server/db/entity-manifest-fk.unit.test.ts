import type { Entity } from "@cubby/schemas/entity";
import { entityRelationshipSchema } from "@cubby/schemas/entity-integrity";
import {
  ENTITY_LINK_KINDS,
  entityLinkEdgeKey,
  entityLinkKinds,
} from "@cubby/schemas/entity-link-catalog";
import { allEntities, entityManifest } from "@cubby/schemas/entity-manifest";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { drizzleSchema as schema } from "~/server/db/drizzle-schema";
import {
  INCOMING_EDGES,
  type IncomingEdge,
} from "~/server/db/entity-incoming-edges";

const entities = allEntities;
type SchemaExport = (typeof schema)[keyof typeof schema];
type SchemaTable = Extract<SchemaExport, PgTable>;
const isSchemaTable = (value: SchemaExport): value is SchemaTable =>
  is(value, PgTable);

// Every real pgTable schema.ts exports — entity tables (Recipe, Product, …)
// AND join/child tables (RecipeSection, ProductImage, PurchaseImage, …) and
// the Better-Auth tables alike. Sourcing FK introspection from here (not a
// hand-picked subset of entity tables) is what makes a join table
// indistinguishable from an entity table AS A SOURCE — the old hand-maintained
// `ENTITY_TABLE` iterated only entity tables, so it was structurally blind to
// `PurchaseImage.imageId` (a join-table column) ever going undeclared. See the
// file-level doc comment on entity-incoming-edges.ts for the fuller rationale.
const ALL_TABLES = Object.values(schema).filter(isSchemaTable);

// entity -> its own local pgTable, resolved by matching the manifest's
// declared `dbTable` name against the real exported tables (the generator
// emits each entity's table under exactly that name).
const ENTITY_TABLE: Partial<Record<Entity, PgTable>> = {};
for (const entity of entities) {
  const dbTable = entityManifest[entity].dbTable;
  if (!dbTable) continue;
  const table = ALL_TABLES.find((t) => getTableConfig(t).name === dbTable);
  if (table) ENTITY_TABLE[entity] = table;
}

// pgTable name (e.g. "Purchase") -> entity (e.g. "purchase"), for resolving an
// FK's target table back to the entity it belongs to (only entities have a
// local table; join/child tables never appear on the right-hand side here).
const ENTITY_BY_TABLE = new Map<string, Entity>();
for (const entity of entities) {
  const table = ENTITY_TABLE[entity];
  if (!table) continue;
  ENTITY_BY_TABLE.set(getTableConfig(table).name, entity);
}

// FK targets that are real pgTables but deliberately NOT entities — each
// needs a one-line reason here, which is the point of assertion 3 below: a
// NEW non-entity FK target fails until someone adds (and justifies) an entry.
//
// schema.ts re-exports the Better-Auth / OAuth-provider tables (auth.schema.ts)
// for the drizzle adapter, so "every pgTable exported from schema.ts" (the
// introspection source; see ALL_TABLES above) pulls in that whole auth
// sub-graph too — not just `user` (AuditLog.userId's target). Auth's own
// internal edges (session -> user, oauth_refresh_token -> oauth_client, etc.)
// all need an entry here as well, since none of them are app-domain entities.
const NON_ENTITY_FK_TARGETS = {
  ProductExperience:
    "one occasion members tried a Product, read only through ranking.experiences",
  HealthStream:
    "one member's history of one type, read only through the Health archive",
  HealthArchiveSegment:
    "immutable R2 archive segment manifest for one HealthStream month, read only through the Health archive",
  CoachingProgram:
    "private program versions referenced by weekly coaching decisions",
  BrowserCompanionGrant:
    "revocable Browser Companion key whose claims and staged uploads a coordination or reservation row records",
  ShipmentSourceCapture:
    "retained shipment source evidence, owned by the shipment intake workflow",
  ShipmentObservation:
    "package tracking observations retained as Shipment child evidence",
  ShipmentSourcePackage:
    "stable source package identities for retained tracking evidence",
  Ask: "the kernel's owed producer call (ADR 0029), not a domain entity",
  // Durable identity (ADR 0006): every payload binds to its own row, and an
  // attachment names its subject here because a subject can be any entity.
  Entity: "durable identity, not a domain entity of its own",
  // The registry every identifier/statement/claim source slug names.
  ExternalSource: "a source slug registry, not a domain entity",
  // Owned wholly by its parent recipe (Recipe -> RecipeSection ->
  // RecipeSectionIngredient) — not independently addressable, so it never
  // graduated to its own entity.
  RecipeSection: "owned wholly by its recipe, not independently addressable",
  RecipeSectionIngredient:
    "owned wholly by its recipe section, not independently addressable",
  MealRecipe:
    "a UUID-addressed recipe occurrence owned by its meal, not an entity",
  CatalogTable:
    "rebuildable catalog table layout projection owned by its ProductCategory, not a domain entity",
  // Background-job bookkeeping (queue/inline processing metadata), not a
  // domain entity a user ever looks up by id.
  BackgroundBatch: "operational bookkeeping, not a domain entity",
  AuditLog: "immutable row-change evidence retained by derived refresh work",
  Decision: "immutable decision log referenced by DecisionCurrentState",
  WriteReceipt:
    "merge undo receipt that owns its recorded row changes, not a domain entity",
  // Better-Auth / OAuth-provider tables (auth.schema.ts) — infrastructure for
  // sign-in and MCP OAuth 2.1, not app-domain entities. Referenced (directly
  // or transitively) by AuditLog.userId and the oauth_* tables' own edges.
  user: "Better-Auth's own table, referenced only by AuditLog.userId",
  session: "Better-Auth's own table (login sessions)",
  oauth_client: "OAuth 2.1 provider table (registered MCP clients)",
  oauth_resource: "OAuth 2.1 provider table (protected resource policy)",
  oauth_refresh_token: "OAuth 2.1 provider table (issued refresh tokens)",
  SourceOrderObservation:
    "immutable source extraction history, not a domain entity",
  AiUsage: "append-only model accounting, not a domain entity",
  EmailClassificationObservation:
    "immutable Email prediction evidence, not a domain entity",
  ImportPreparedOrder:
    "immutable purchase-import evidence preparation, not a domain entity",
  ImportSourceClaim: "retained source authority for imported evidence",
  ImportSourceOrder:
    "an accepted original order owned by a retained import source",
  ImageDerivative: "a non-gallery representation owned by its original Image",
  ImageProcessingSubmission:
    "fixed membership of an explicit image-processing request",
  OrderMail: "normalized mailbox evidence, not a domain entity",
  account:
    "Better-Auth's linked sign-in account, the Google connection a calendar source reads through",
  GoogleCalendarSource:
    "an imported Google calendar, owner of its synced events, occurrences and sync state",
  OrderMailEvent: "one normalized lifecycle event inside a mailbox message",
  OutingSet:
    "a UUID-addressed performance slot owned by its outing, not a standalone entity",
};

/**
 * Entity-targeting FKs normally belong to a declared local graph path (or its
 * inverse). These non-entity source tables only carry owned/metadata state, so
 * rendering a relationship branch for them would expose implementation rows
 * rather than a navigable record relationship. Keeping the reason beside each
 * exemption makes a new FK fail closed, and makes an obsolete exemption fail
 * once its edge becomes graph-visible.
 */
const NON_GRAPH_ENTITY_FK_EXEMPTIONS = {
  "InventoryStockCare.inventoryEntryId": {
    classification: "ownership",
    reason: "stock tags and notes belong to one inventory entry",
  },
  "InventoryTagTask.inventoryEntryId": {
    classification: "ownership",
    reason: "each task link belongs to a tag on one inventory entry",
  },
  "InventoryTagTask.taskId": {
    classification: "metadata",
    reason: "inventory presents an optional task linked to the applied tag",
  },
  "ProjectReportDraft.projectId": {
    classification: "metadata",
    reason: "saved report outline and estimate revisions owned by one project",
  },
  "Color.brandId": {
    classification: "ownership",
    reason: "a brand's own colors belong to it, read through the Colors chart",
  },
  "ProductFit.memberId": {
    classification: "ownership",
    reason: "the member owns their fit judgment, read through Wardrobe fit",
  },
  "ProductFit.productId": {
    classification: "ownership",
    reason: "a fit judgment is scoped to one exact Product variant",
  },
  "ProductUse.memberId": {
    classification: "ownership",
    reason:
      "the member owns their wear history, summarized in Wardrobe insights",
  },
  "ProductUse.productId": {
    classification: "ownership",
    reason: "a logged wear day is scoped to one exact Product variant",
  },
  "UtilityBill.vendorAccountId": {
    classification: "metadata",
    reason: "billed use by service, read only through the utility contract",
  },
  "UtilityBill.purchaseId": {
    classification: "metadata",
    reason: "billed use by service, read only through the utility contract",
  },
  "HealthConnection.installId": {
    classification: "metadata",
    reason: "binds health consent to the originating installation",
  },
  "EntityLink[artistMember].from": {
    classification: "ownership",
    reason:
      "group-to-member artist hierarchy managed via Artist.members/memberOf slots",
  },
  "EntityLink[artistMember].to": {
    classification: "ownership",
    reason:
      "member-to-group artist hierarchy managed via Artist.members/memberOf slots",
  },
  "OutingSet.outingId": {
    classification: "ownership",
    reason: "performance sets are owned child rows of their parent Outing",
  },
  "OutingSet.placeOverrideId": {
    classification: "metadata",
    reason: "optional per-set venue override managed on the Outing detail slot",
  },
  "OutingSetArtist.artistId": {
    classification: "metadata",
    reason:
      "ordered artist billing credits on an OutingSet, surfaced through artistActivity",
  },
  "OutingAttendance.outingId": {
    classification: "ownership",
    reason:
      "per-member attendance rows are owned child rows of their parent Outing",
  },
  "OutingAttendance.ledgerPartyId": {
    classification: "ownership",
    reason: "attendance records belong to the attending household LedgerParty",
  },
  "OutingSetAttendance.ledgerPartyId": {
    classification: "ownership",
    reason: "per-set ratings and notes belong to the attending LedgerParty",
  },
  "RankingComparison.ledgerPartyId": {
    classification: "ownership",
    reason:
      "pairwise ranking judgements belong to the casting household LedgerParty",
  },
  "RankingComparison.productAId": {
    classification: "metadata",
    reason:
      "append-only pairwise ranking vote targeting a Product, read through /rankings",
  },
  "RankingComparison.productBId": {
    classification: "metadata",
    reason:
      "append-only pairwise ranking vote targeting a Product, read through /rankings",
  },
  "ProductExperience.productId": {
    classification: "ownership",
    reason: "an occasion a Product was tried, read through ranking.experiences",
  },
  "ProductExperience.previousProductId": {
    classification: "metadata",
    reason:
      "the Product an experience was corrected from, kept to undo the move",
  },
  "ProductExperience.placeId": {
    classification: "metadata",
    reason: "optional place on an experience, read through ranking.experiences",
  },
  "ProductExperience.imageId": {
    classification: "metadata",
    reason: "optional photo on an experience, read through ranking.experiences",
  },
  "ProductExperienceParticipant.ledgerPartyId": {
    classification: "ownership",
    reason: "a member's own note and score, read through ranking.experiences",
  },
  "RankingComparison.recipeAId": {
    classification: "metadata",
    reason:
      "append-only pairwise ranking vote targeting a Recipe, read through /rankings",
  },
  "RankingComparison.recipeBId": {
    classification: "metadata",
    reason:
      "append-only pairwise ranking vote targeting a Recipe, read through /rankings",
  },
  "HealthConnection.memberId": {
    classification: "ownership",
    reason: "the member controls which health types the phone can upload",
  },
  "HealthCoverage.memberId": {
    classification: "ownership",
    reason: "sync progress belongs to the member’s private archive",
  },
  "HealthStream.memberId": {
    classification: "ownership",
    reason: "reading lookups require a separate health access check",
  },
  "CoachingProgram.memberId": {
    classification: "ownership",
    reason: "goal versions belong to one member",
  },
  "CoachingDayReview.memberId": {
    classification: "ownership",
    reason: "only the member can classify diary days",
  },
  "CoachingCheckIn.memberId": {
    classification: "ownership",
    reason: "weekly decisions belong to the member who made them",
  },
  "CoachingDailyState.memberId": {
    classification: "ownership",
    reason: "derived trends are private coaching state",
  },
  "CoachingReplayState.memberId": {
    classification: "ownership",
    reason:
      "replay dirty watermark belongs to one member's private coaching state",
  },
  "CoachingDiaryDay.memberId": {
    classification: "ownership",
    reason: "cached Diary summaries are private coaching state",
  },
  "CoachingHistoryRecord.memberId": {
    classification: "ownership",
    reason: "historical inputs belong to the importing member",
  },
  "CoachingHistoryBatch.memberId": {
    classification: "ownership",
    reason: "replay receipts are scoped to the importing member",
  },

  "PhotoInventoryEvidence.locationId": {
    classification: "metadata",
    reason: "immutable photo observations retain their original location",
  },
  "PhotoInventoryEvidence.runId": {
    classification: "metadata",
    reason: "records the Run that requested the photo observation",
  },
  "MailHandlingReceipt.runId": {
    classification: "metadata",
    reason: "retains the requesting Run's exact mail handling receipt",
  },
  "ShopSyncWindowReceipt.runId": {
    classification: "metadata",
    reason: "retains the requesting Run's Shop sync window receipt",
  },
  "ParcelSyncReceipt.runId": {
    classification: "metadata",
    reason: "retains the requesting Run's Parcel sync receipt",
  },
  "ShipmentTrackingRegistration.shipmentId": {
    classification: "metadata",
    reason: "the Shipment a tracking API account polls for carrier scans",
  },
  "MailHandlingReceipt.emailId": {
    classification: "metadata",
    reason: "retains the original Email addressed by a mail handling receipt",
  },
  "ShipmentTrackingLink.emailId": {
    classification: "metadata",
    reason: "the Email that printed a public tracking page the poller re-reads",
  },
  "ShipmentTrackingLink.shipmentId": {
    classification: "metadata",
    reason: "the Shipment a polled tracking page last recorded evidence on",
  },
  "ShipmentTrackingLink.purchaseId": {
    classification: "metadata",
    reason: "the Purchase that scopes a polled tracking page's evidence",
  },
  "FinancialEvidenceAlias.observationId": {
    classification: "ownership",
    reason:
      "evidence aliases are scoped child evidence of an immutable observation",
  },
  "FinancialEvidenceAlias.eventId": {
    classification: "metadata",
    reason:
      "scopes retained alias evidence without establishing accepted financial ownership",
  },
  "FinancialEvidenceAlias.historicalTransactionId": {
    classification: "metadata",
    reason:
      "retains original transaction bindings without resolving the current accepted owner",
  },

  "ShipmentSourcePackage.shipmentId": {
    classification: "ownership",
    reason: "source package identity owned by its accepted Shipment",
  },
  "ShipmentItem.shipmentId": {
    classification: "ownership",
    reason: "parcel-level item membership owned by its Shipment",
  },
  "ShipmentTrackingKey.shipmentId": {
    classification: "ownership",
    reason: "normalized tracking-key lookup index owned by its Shipment",
  },
  "ShipmentItem.productId": {
    classification: "metadata",
    reason:
      "scopes which Product belongs to a split Shipment parcel for display",
  },
  "ShipmentItem.expenseId": {
    classification: "metadata",
    reason:
      "optional Expense line pointer for parcel-level Shipment item membership",
  },
  "EntityImagePreference.coverImageId": {
    classification: "metadata",
    reason:
      "root-local pinned cover preference on an entity; cascades on Image deletion",
  },
  "EntityHiddenImage.imageId": {
    classification: "metadata",
    reason:
      "root-local display hide preference on an entity; cascades on Image deletion",
  },
  "ImageSubject.imageId": {
    classification: "ownership",
    reason:
      "per-image subject tags owned by their Image for multi-subject display scoping",
  },
  "RunStep.runId": {
    classification: "ownership",
    reason: "a step-ledger Run's own ordered steps",
  },
  "SourceOrderObservation.ledgerPartyId": {
    classification: "ownership",
    reason: "the source evidence belongs to its capturing ledger party",
  },
  "SourceOrderObservation.emailId": {
    classification: "metadata",
    reason: "retains the source Email identity for captured order evidence",
  },
  "SourceOrderObservation.purchaseId": {
    classification: "metadata",
    reason:
      "immutable extraction history retains the original Purchase identity",
  },
  "SourceOrderObservation.vendorId": {
    classification: "metadata",
    reason: "immutable extraction history retains the original Vendor identity",
  },
  "SourceOrderObservation.runId": {
    classification: "metadata",
    reason: "records the Run that captured the extraction",
  },
  "SourceOrderObservation.primaryDocumentImageId": {
    classification: "metadata",
    reason: "retains optional source media until explicit Image deletion",
  },
  "SourceOrderObservation.screenshotImageId": {
    classification: "metadata",
    reason: "retains optional screenshot media until explicit Image deletion",
  },
  "EmailCandidateObservation.emailId": {
    classification: "metadata",
    reason: "immutable evidence about an Email",
  },
  "EmailCandidateObservation.runId": {
    classification: "metadata",
    reason: "records the original Run that produced the evidence",
  },
  "EmailClassificationObservation.emailId": {
    classification: "metadata",
    reason: "immutable evidence about an Email",
  },
  "EmailClassificationObservation.runId": {
    classification: "metadata",
    reason: "records the original Run that produced the evidence",
  },
  "EmailRetrievalFailure.emailId": {
    classification: "metadata",
    reason: "immutable evidence about an Email",
  },
  "EmailRetrievalFailure.runId": {
    classification: "metadata",
    reason: "records the original Run that produced the evidence",
  },

  "ImportPreparedOrder.targetPurchaseId": {
    classification: "metadata",
    reason:
      "an immutable reviewed import target is shown in Run findings; preparations are operational captures, not navigable entities",
  },
  "ImportPreparedOrder.vendorId": {
    classification: "metadata",
    reason:
      "the Vendor named during import preparation; the committed Purchase carries the navigable Vendor edge",
  },
  // Caller attribution. AuditLog and AiUsage are append-only telemetry, not
  // entities, so the device/run they name is recorded provenance, not a
  // navigable relationship.
  "AuditLog.deviceId": {
    classification: "metadata",
    reason: "records the Apple install a write came from",
  },
  "AuditLog.runId": {
    classification: "metadata",
    reason: "records the Run a write belonged to",
  },
  "AiUsage.runId": {
    classification: "metadata",
    reason: "records the Run a model call belonged to",
  },
  "RunPushRegistration.runId": {
    classification: "ownership",
    reason: "a push registration owned by its Run",
  },
  "DeviceMachineKey.deviceId": {
    classification: "ownership",
    reason: "machine identity keys owned by their physical Device",
  },
  "DeviceAlertDelivery.deviceId": {
    classification: "ownership",
    reason:
      "pending and accepted result-alert receipts owned by the native install",
  },
  "DeliveryLiveActivityRegistration.deviceId": {
    classification: "ownership",
    reason:
      "delivery Live Activity push-to-start and update tokens owned by the native install",
  },
  "RunPushRegistration.deviceId": {
    classification: "metadata",
    reason: "the native install that registered for pushes",
  },
  "PhotoGroupProposal.runId": {
    classification: "ownership",
    reason: "a photo-inventory run's proposed item groupings",
  },
  "PhotoGroupProposal.productCreateBrandId": {
    classification: "metadata",
    reason:
      "the canonical Brand selected for a pending photo Product creation or edit",
  },
  "PhotoGroupProposal.productId": {
    classification: "metadata",
    reason: "the Product a proposed photo group chose or committed to",
  },
  "PhotoGroupProposal.inventoryLocationId": {
    classification: "metadata",
    reason: "where a proposed photo group's inventory will be received",
  },
  "PhotoGroupProposal.inventoryOwnerPartyId": {
    classification: "metadata",
    reason: "the member a proposed photo group's inventory will belong to",
  },
  "PhotoGroupProposal.productCreateCategoryId": {
    classification: "metadata",
    reason: "the category a proposed photo group's new Product is filed under",
  },
  // run's own child rows. Each source table is operational
  // bookkeeping (see NON_ENTITY_FK_TARGETS above), not an entity, so these
  // stay ordinary non-graph exemptions rather than needing a declared
  // relationship. `Purchase.runId` and `Run.predecessorRunId`
  // are NOT exempted here on purpose: both source purchase and
  // run, which are entities, so the guard below correctly
  // demands a real graph path for them (as it already does for
  // `Run.ledgerPartyId`/`vendorAccountId`/`vendorId`).
  "RunOperation.runId": {
    classification: "ownership",
    reason: "one idempotent operation owned by its run",
  },
  "RunControlEvent.runId": {
    classification: "ownership",
    reason: "a control-plane event (pause/resume/prompt/...) owned by its run",
  },
  "ImportSourceClaim.firstRunId": {
    classification: "metadata",
    reason: "records the run that first captured this idempotent source claim",
  },
  "ImportSourceClaim.lastRunId": {
    classification: "metadata",
    reason:
      "records the run that most recently confirmed this idempotent source claim",
  },
  "ImportPreparedOrder.runId": {
    classification: "ownership",
    reason: "immutable prepared-order evidence owned by its run",
  },
  "ImportPreparedOrder.primaryDocumentImageId": {
    classification: "metadata",
    reason: "immutable prepared evidence retains its primary source document",
  },
  "ImportPreparedOrder.screenshotImageId": {
    classification: "metadata",
    reason: "immutable prepared evidence retains its browser screenshot",
  },
  "GoogleCalendarSource.memberId": {
    classification: "metadata",
    reason:
      "assigns an imported Google calendar's events to a member for display",
  },
  "BrowserCompanionGrant.ledgerPartyId": {
    classification: "metadata",
    reason: "restricts a Browser Companion key to its issuing member",
  },
  "BrowserMediaReservation.ledgerPartyId": {
    classification: "metadata",
    reason:
      "binds a staged Browser Companion upload to the member that staged it",
  },
  "BrowserOrderLocator.ledgerPartyId": {
    classification: "metadata",
    reason: "scopes Browser Companion order memory to one member",
  },
  "BrowserOrderLocator.vendorId": {
    classification: "metadata",
    reason: "names the Vendor a verified order locator belongs to",
  },
  "BrowserOrderLocator.purchaseId": {
    classification: "metadata",
    reason: "links advisory order memory to the Purchase it was read for",
  },
  "BrowserProductEvidence.ledgerPartyId": {
    classification: "metadata",
    reason: "scopes observed product pages to one member",
  },
  "BrowserProductEvidence.vendorId": {
    classification: "metadata",
    reason: "names the Vendor whose site a product page was observed on",
  },
  "BrowserProductEvidence.productId": {
    classification: "metadata",
    reason: "links an observed product page to its Product",
  },
  "BrowserAgentCommand.runId": {
    classification: "ownership",
    reason: "ephemeral browser observation commands owned by their repair Run",
  },
  "BrowserAgentCommand.ledgerPartyId": {
    classification: "metadata",
    reason: "scopes queued browser observation commands to one member",
  },
  "BrowserRepairProposal.runId": {
    classification: "ownership",
    reason: "member-reviewed repair proposals owned by their repair Run",
  },
  "BrowserRepairProposal.purchaseId": {
    classification: "metadata",
    reason: "scopes a repair proposal to the target Purchase it was built for",
  },
  "BrowserRepairProposal.vendorAccountId": {
    classification: "metadata",
    reason:
      "scopes an account-wide repair proposal to the target VendorAccount it was built for",
  },
  "BrowserRepairProposal.productId": {
    classification: "metadata",
    reason:
      "scopes a product-focused repair proposal to the target Product it was built for",
  },
  "BrowserRepairProposal.ledgerPartyId": {
    classification: "metadata",
    reason: "scopes a repair proposal to the initiating member",
  },
  "ImportSourceClaim.ledgerPartyId": {
    classification: "metadata",
    reason: "scopes import provenance to a household member",
  },
  "ImportSourceClaim.vendorAccountId": {
    classification: "metadata",
    reason: "records which vendor login supplied the evidence",
  },
  "ImportSourceOrder.purchaseId": {
    classification: "metadata",
    reason: "idempotency provenance for the purchase created from evidence",
  },
  "ImportSourceProduct.expenseId": {
    classification: "metadata",
    reason:
      "receipt provenance follows an editable Expense, while the workflow child is not a navigable entity",
  },
  "ImportSourceProduct.productId": {
    classification: "metadata",
    reason:
      "an original line binding supplies retained variant evidence through Product and Purchase research context; the child row is not a navigable entity",
  },
  "MailboxCursor.ledgerPartyId": {
    classification: "metadata",
    reason: "member-scoped mailbox synchronization checkpoint",
  },
  "MailboxMessage.ledgerPartyId": {
    classification: "metadata",
    reason: "member-scoped canonical mailbox message identity",
  },
  "MailboxMessage.emailId": {
    classification: "metadata",
    reason:
      "nullable promotion link from canonical mailbox message identity to an Email entity",
  },
  "MailboxMessage.discoveryRunId": {
    classification: "metadata",
    reason:
      "nullable discovery Run attribution for canonical mailbox message identities",
  },
  "OrderMail.ledgerPartyId": {
    classification: "metadata",
    reason: "member-scoped normalized mailbox evidence",
  },
  "OrderMail.vendorId": {
    classification: "metadata",
    reason: "classified vendor for normalized mailbox evidence",
  },
  "OrderMailAttachment.imageId": {
    classification: "metadata",
    reason: "normalized mail attachment stored as image evidence",
  },
  "ImageDerivative.imageId": {
    classification: "ownership",
    reason: "a non-gallery transparent representation is owned by its original",
  },
  // An Image job's attempts, events and submission memberships are its child
  // tables, not entities; the job's attempts slot reads them directly.
  "ImageProcessingEvent.jobId": {
    classification: "ownership",
    reason: "a processing step an Image job recorded, owned by that job",
  },
  "ImageProcessingSubmissionJob.jobId": {
    classification: "metadata",
    reason: "records which submissions scheduled or retried an Image job",
  },
  "PurchasePaymentEvidence.purchaseId": {
    classification: "metadata",
    reason: "payment matching evidence owned by a purchase",
  },
  "LedgerSourceClaim.expenseId": {
    classification: "metadata",
    reason: "ledger reconciliation provenance, not a navigable domain record",
  },
  "LedgerSourceClaim.ledgerTransferId": {
    classification: "metadata",
    reason: "ledger reconciliation provenance, not a navigable domain record",
  },
  "ProductConversionCoverage.productId": {
    classification: "ownership",
    reason: "derived conversion-coverage state owned by the product",
  },
  "ProductCatalogEntry.productId": {
    classification: "ownership",
    reason: "derived product-group state owned by the product",
  },
  "CatalogTable.categoryId": {
    classification: "ownership",
    reason: "derived catalog table layout owned by the product category",
  },
  "ExternalSource.vendorId": {
    classification: "metadata",
    reason: "names the Vendor a source slug is; registry metadata",
  },
  "ProductUnitMapping.productId": {
    classification: "ownership",
    reason: "derived unit-mapping state owned by the product",
  },
  "RecipeSectionIngredientOption.ingredientId": {
    classification: "metadata",
    reason:
      "alternative option rows belong to their parent RecipeSectionIngredient line rather than exposing a separate navigable relationship",
  },
  "RecipeSectionIngredientOption.subRecipeId": {
    classification: "metadata",
    reason:
      "alternative option rows belong to their parent RecipeSectionIngredient line rather than exposing a separate navigable relationship",
  },
} as const satisfies Record<
  string,
  { classification: "metadata" | "ownership"; reason: string }
>;

interface IntrospectedEdge {
  /** `${sourceTableName}.${sourceColumnName}`, e.g. "EntityAttachment.imageId". */
  key: string;
  sourceEntity: Entity | undefined;
  targetTableName: string;
  targetEntity: Entity | undefined;
}

/** Which `EntityLink` end a composite FK binds, if it is one of the two. */
function linkEndOfFk(
  sourceTableName: string,
  columns: readonly { name: string }[],
): "from" | "to" | null {
  if (sourceTableName !== "EntityLink") return null;
  const names = columns.map((column) => column.name);
  if (names.includes("fromEntityId")) return "from";
  if (names.includes("toEntityId")) return "to";
  return null;
}

/** Every FK column in schema.ts, source table included (join tables too). */
const INTROSPECTED_FK_EDGES: readonly IntrospectedEdge[] = (() => {
  const edges: IntrospectedEdge[] = [];
  for (const table of ALL_TABLES) {
    const config = getTableConfig(table);
    const sourceTableName = config.name;
    const sourceEntity = ENTITY_BY_TABLE.get(sourceTableName);
    for (const fk of config.foreignKeys) {
      const ref = fk.reference();
      const targetTableName = getTableConfig(ref.foreignTable).name;
      // `EntityLink`'s two composite FKs to `Entity(id, kind)` carry one edge
      // per link kind and end; the row's kind (CHECKed from the declaration)
      // fixes which entity table each lands on.
      const linkEnd = linkEndOfFk(sourceTableName, ref.columns);
      if (linkEnd) {
        for (const kind of entityLinkKinds) {
          const targetEntity = ENTITY_LINK_KINDS[kind][linkEnd];
          edges.push({
            key: entityLinkEdgeKey(kind, linkEnd),
            sourceEntity,
            targetTableName: entityManifest[targetEntity].dbTable ?? "",
            targetEntity,
          });
        }
        continue;
      }
      const targetEntity = ENTITY_BY_TABLE.get(targetTableName);
      for (const [index, column] of ref.columns.entries()) {
        // Composite scope columns constrain ownership; only the column targeting
        // the entity primary key is a navigable entity reference.
        if (targetEntity && ref.foreignColumns[index]?.name !== "id") continue;
        edges.push({
          key: `${sourceTableName}.${column.name}`,
          sourceEntity,
          targetTableName,
          targetEntity,
        });
      }
    }
  }
  return edges;
})();

/** Every FK named by a local graph path or its declared inverse. */
function graphPathEdgeKeys(): ReadonlySet<string> {
  const keys = new Set<string>();
  const add = (
    steps: readonly { edge: string; direction: "outgoing" | "incoming" }[],
  ) => {
    for (const step of steps)
      if (!step.edge.startsWith("Relationship.")) keys.add(step.edge);
  };
  for (const entity of entities) {
    for (const literal of entityManifest[entity].relationships) {
      const relationship = entityRelationshipSchema.parse(literal);
      const sources = [
        {
          provenance: relationship.provenance,
          inverse: relationship.inverse,
        },
        ...relationship.sources,
      ];
      for (const source of sources) {
        if (source.provenance.kind === "local-path")
          add(source.provenance.steps);
        if (source.inverse) add(source.inverse.steps);
      }
    }
  }
  return keys;
}

describe("entity manifest FK guard", () => {
  it("every FK pointing at an entity's table is declared in INCOMING_EDGES", () => {
    const edges = INTROSPECTED_FK_EDGES.filter(
      (
        edge,
      ): edge is IntrospectedEdge & {
        targetEntity: Entity;
      } => edge.targetEntity !== undefined,
    );
    // Introspection actually found FKs targeting entities — an empty result
    // here would mean this test is vacuously (and silently) passing.
    expect(edges.length).toBeGreaterThan(0);
    const missing = edges
      .filter((edge) => !(edge.key in INCOMING_EDGES[edge.targetEntity]))
      .map(
        (e) =>
          `\`${e.key}\` references ${e.targetTableName} but is not declared in \`INCOMING_EDGES.${e.targetEntity}\`.`,
      );
    expect(missing).toEqual([]);
  });

  it("every declared INCOMING_EDGES entry matches a real FK, or is marked unconstrained", () => {
    const foundByTarget = new Map<Entity, Set<string>>();
    const polymorphicEntityKeys = new Set<string>();
    for (const edge of INTROSPECTED_FK_EDGES) {
      if (edge.targetEntity !== undefined) {
        const set = foundByTarget.get(edge.targetEntity) ?? new Set<string>();
        set.add(edge.key);
        foundByTarget.set(edge.targetEntity, set);
      } else if (edge.targetTableName === "Entity") {
        polymorphicEntityKeys.add(edge.key);
      }
    }
    const missing: string[] = [];
    for (const entity of entities) {
      const targetKeys = foundByTarget.get(entity);
      for (const [key, edge] of Object.entries(INCOMING_EDGES[entity])) {
        if (edge.unconstrained) continue;
        if (!targetKeys?.has(key) && !polymorphicEntityKeys.has(key)) {
          missing.push(
            `INCOMING_EDGES.${entity}["${key}"] has no matching FK targeting ${entity} in schema.ts — a typo, wrong target entity, renamed column, or it should be marked \`unconstrained: true\`.`,
          );
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("every FK target is either an entity or an allowlisted non-entity table", () => {
    const unexplained = INTROSPECTED_FK_EDGES.filter(
      (e) => !e.targetEntity && !(e.targetTableName in NON_ENTITY_FK_TARGETS),
    ).map(
      (e) =>
        `\`${e.key}\` references ${e.targetTableName}, which is neither an entity table nor in NON_ENTITY_FK_TARGETS — add it there with a one-line reason, or point it at an entity.`,
    );
    expect(unexplained).toEqual([]);
  });

  it("accounts for every entity-targeting FK with a graph path or classified non-entity edge", () => {
    const edges = INTROSPECTED_FK_EDGES;
    const graphEdges = graphPathEdgeKeys();
    const edgesByKey = new Map(edges.map((edge) => [edge.key, edge]));
    const missing = edges
      .filter(
        (
          edge,
        ): edge is IntrospectedEdge & {
          targetEntity: Entity;
        } => edge.targetEntity !== undefined,
      )
      .filter(
        (edge) =>
          !graphEdges.has(edge.key) &&
          !(edge.key in NON_GRAPH_ENTITY_FK_EXEMPTIONS),
      )
      .map(
        (edge) =>
          `\`${edge.key}\` targets ${edge.targetEntity}, but no graph path/inverse names it and it has no NON_GRAPH_ENTITY_FK_EXEMPTIONS classification.`,
      );
    const stale = Object.entries(NON_GRAPH_ENTITY_FK_EXEMPTIONS).flatMap(
      ([key, exemption]) => {
        const edge = edgesByKey.get(key);
        if (!edge)
          return [`\`${key}\` is exempted but is no longer a schema FK.`];
        if (!edge.targetEntity)
          return [`\`${key}\` is exempted but does not target an entity.`];
        if (edge.sourceEntity)
          return [
            `\`${key}\` is exempted even though its source is entity ${edge.sourceEntity}; declare a graph path instead.`,
          ];
        if (graphEdges.has(key))
          return [`\`${key}\` is exempted but is now named by a graph path.`];
        if (exemption.reason.trim().length === 0)
          return [`\`${key}\` has an empty exemption reason.`];
        return [];
      },
    );
    expect([...missing, ...stale]).toEqual([]);
  });
});

/**
 * The claim `relationships` makes that the old flat `references: Entity[]`
 * could not: not just THAT recipe reaches ingredient, but through exactly which
 * foreign keys, in which direction. That turns a doc comment into something
 * Drizzle's own metadata can adjudicate — the join-table and multi-hop entries
 * were previously unguarded by any test at all.
 */
describe("relationship provenance", () => {
  /** `Table.column` -> the table that FK points AT. Every FK in schema.ts. */
  const FK_TARGET = new Map<string, string>();
  for (const edge of INTROSPECTED_FK_EDGES) {
    FK_TARGET.set(edge.key, edge.targetTableName);
  }

  /**
   * An FK to `Entity` (an attachment's subject) lands on whichever entity
   * tables declare it in INCOMING_EDGES; ids are unique across them.
   */
  const landingTables = (edgeKey: string): string[] => {
    const target = FK_TARGET.get(edgeKey);
    if (target !== "Entity") return target === undefined ? [] : [target];
    return entities.flatMap((entity) => {
      const table = entityManifest[entity].dbTable;
      return table && edgeKey in INCOMING_EDGES[entity] ? [table] : [];
    });
  };

  /** One walker step; `finalTable` resolves an outgoing multi-target edge. */
  const stepFrom = (
    at: string,
    step: { edge: string; direction: "outgoing" | "incoming" },
    finalTable: string | null,
  ): { at: string } | { error: string } => {
    const targets = landingTables(step.edge);
    if (targets.length === 0)
      return { error: `\`${step.edge}\` is not a real FK.` };
    const holder = sourceTableOf(step.edge);
    if (step.direction === "outgoing") {
      if (holder !== at)
        return {
          error: `outgoing \`${step.edge}\` starts on ${holder}, not ${at}.`,
        };
      if (targets.length === 1) return { at: targets[0]! };
      return finalTable !== null && targets.includes(finalTable)
        ? { at: finalTable }
        : { error: `outgoing \`${step.edge}\` has several targets.` };
    }
    return targets.includes(at)
      ? { at: holder }
      : {
          error: `incoming \`${step.edge}\` targets ${targets.join(" | ")}, not ${at}.`,
        };
  };

  /** The table a step's edge lives ON — the left half of its `Table.column` key. */
  const sourceTableOf = (edgeKey: string): string => {
    if (edgeKey.startsWith("EntityLink[")) return "EntityLink";
    const [table] = edgeKey.split(".");
    return table ?? "";
  };

  it("walks every local path, named provenance source, and inverse across real FKs", () => {
    const failures: string[] = [];
    const walk = (
      start: string,
      steps: readonly { edge: string; direction: "outgoing" | "incoming" }[],
      where: string,
      finalTable: string | null = null,
    ): string | null => {
      let at = start;
      for (const [index, step] of steps.entries()) {
        const next = stepFrom(
          at,
          step,
          index === steps.length - 1 ? finalTable : null,
        );
        if ("error" in next) {
          failures.push(`${where}: ${next.error}`);
          return null;
        }
        at = next.at;
      }
      return at;
    };

    for (const entity of entities) {
      const sourceTable = entityManifest[entity].dbTable;
      for (const literal of entityManifest[entity].relationships) {
        const relationship = entityRelationshipSchema.parse(literal);
        const targetTable = entityManifest[relationship.target].dbTable;
        const sources = [
          {
            key: relationship.sourceKey ?? relationship.key,
            provenance: relationship.provenance,
            inverse: relationship.inverse,
          },
          ...relationship.sources,
        ];
        for (const source of sources) {
          if (source.provenance.kind !== "local-path") continue;
          const where = `${entity}.${relationship.key}[${source.key}]`;
          if (!sourceTable) {
            failures.push(
              `${where}: source entity has no dbTable to start from.`,
            );
            continue;
          }
          if (!targetTable) {
            failures.push(
              `${where}: target "${relationship.target}" has no dbTable.`,
            );
            continue;
          }
          expect(source.inverse, `${where} has no inverse`).toBeDefined();
          if (!source.inverse) continue;
          const landed = walk(
            sourceTable,
            source.provenance.steps,
            where,
            targetTable,
          );
          if (landed !== null && landed !== targetTable) {
            failures.push(
              `${where}: path ends on ${landed}, but target "${relationship.target}" is ${targetTable}.`,
            );
          }
          const returned = walk(
            targetTable,
            source.inverse.steps,
            `${where}.inverse`,
            sourceTable,
          );
          if (returned !== null && returned !== sourceTable) {
            failures.push(
              `${where}.inverse: path ends on ${returned}, but source "${entity}" is ${sourceTable}.`,
            );
          }
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it("backs every unconstrained relationship with an edge marked unconstrained", () => {
    const failures: string[] = [];
    for (const entity of entities) {
      for (const literal of entityManifest[entity].relationships) {
        const rel = entityRelationshipSchema.parse(literal);
        const sources = [
          { key: rel.sourceKey ?? rel.key, provenance: rel.provenance },
          ...rel.sources,
        ];
        for (const source of sources) {
          const { provenance } = source;
          if (provenance.kind !== "unconstrained") continue;
          const { edge } = provenance;
          // It must NOT be a real FK (that's what unconstrained means) and it
          // must be declared as such on the target's incoming edges.
          if (FK_TARGET.has(edge)) {
            failures.push(
              `${entity}.${rel.key}[${source.key}]: \`${edge}\` IS a real FK — declare it as a local-path instead.`,
            );
            continue;
          }
          const targetEdges: Readonly<Record<string, IncomingEdge>> =
            INCOMING_EDGES[rel.target];
          const declared = targetEdges[edge];
          if (!declared?.unconstrained) {
            failures.push(
              `${entity}.${rel.key}[${source.key}]: \`${edge}\` is not marked \`unconstrained\` in INCOMING_EDGES.${rel.target}.`,
            );
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("names real source columns on every external relationship", () => {
    // No FK to check (the other system has no table here), so the guard is
    // that the columns carrying the link actually exist.
    const COLUMNS = new Set<string>();
    for (const table of ALL_TABLES) {
      const config = getTableConfig(table);
      for (const column of config.columns) {
        COLUMNS.add(`${config.name}.${column.name}`);
      }
    }

    const failures: string[] = [];
    for (const entity of entities) {
      for (const literal of entityManifest[entity].relationships) {
        const rel = entityRelationshipSchema.parse(literal);
        const sources = [
          { key: rel.sourceKey ?? rel.key, provenance: rel.provenance },
          ...rel.sources,
        ];
        for (const source of sources) {
          if (source.provenance.kind !== "external") continue;
          for (const column of source.provenance.sourceColumns) {
            if (!COLUMNS.has(column)) {
              failures.push(
                `${entity}.${rel.key}[${source.key}]: \`${column}\` is not a real column in schema.ts.`,
              );
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});
