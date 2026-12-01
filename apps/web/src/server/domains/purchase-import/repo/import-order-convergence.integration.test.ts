import type { ActorContext } from "@cubby/schemas/context";
import { emailPurchaseLink } from "@cubby/schemas/email-fields";
import { financialBookingInput } from "@cubby/schemas/financial-booking";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { and, eq, inArray, isNull, like, or } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  completeDescribeImageJobs,
  convergenceNames,
  convergenceProjection,
  createConvergenceFixtures,
  importBrowserOrder,
  ingestGmailEvidence,
  listDescribeImageJobs,
  productPhotos,
  shirtGroup,
  sha256Hex,
  syntheticOrderIds,
  wardrobePhotos,
} from "tooling/convergence-harness";
import { buildEntity } from "tooling/factories/build";
import {
  buildKernelContext,
  createFixtureWithContext,
} from "tooling/scenarios/context";
import { type TestDbContext, withTestDb } from "tooling/test-setup";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { drizzleSchema as schema } from "~/server/db/drizzle-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  decision,
  drift,
  evidenceBinding,
  factKey,
  manualEntry,
  recordKey,
  scopeState,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { emailScaffold } from "~/server/domains/email/repo/email";
import {
  commitFinancialBooking,
  previewFinancialBooking,
} from "~/server/domains/financial-transaction/repo/financial-booking";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { setMemberLoginParty } from "~/server/domains/ledger-party/repo/member-login";
import { productionPhotoImportCommitPorts } from "~/server/domains/photo-import/repo/photo-import-commit";
import {
  finalizePhotoRun,
  startPhotoInventoryRun,
} from "~/server/domains/photo-import/repo/run/photo-run";
import {
  approvePhotoGroupProposals,
  listPhotoGroupProposals,
  proposePhotoGroups,
} from "~/server/domains/photo-import/repo/run/proposals";
import { stagePhotoImport } from "~/server/domains/photo-import/service/photo-import-stage.service";
import { mergeProducts } from "~/server/domains/product/repo/merge";
import { acceptedOrders } from "~/server/domains/purchase-import/repo/accepted-order-read";
import { loadRunDetail } from "~/server/domains/run/repo/run-detail";
import { publishRunFinding } from "~/server/domains/run/repo/run-finding";
import {
  sourceObservationColumns,
  sourceObservationFrom,
} from "~/server/domains/transaction-import/repo/source-observation-state";
import { updateSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { executeEntity } from "~/server/entity-kernel/execute";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { buildCrudServices } from "~/server/http/request-context";
import { decide } from "~/server/kernel/api";
import { computeBatch } from "~/server/kernel/compute";
import type { Binding } from "~/server/kernel/define";
import { difference } from "~/server/kernel/diff";
import { heldBaselineGap, isDriftGap } from "~/server/kernel/held-gap";
import { productionKernel } from "~/server/kernel/kernel";
import { bindingFactKey } from "~/server/kernel/keys";
import { runOnePass } from "~/server/kernel/pass";
import {
  captureBackgroundQueue,
  drainStoredDerived,
} from "~/server/testing/background-queue";
import { dollarExpenseColumns } from "~/server/testing/repo.fixtures";

import { startImportRunFixture } from "../service/import-run.fixtures";
import { resolveRunFinding } from "./findings";
import { prepareSourceOrderReconciliation } from "./reconciliation";
import { commitAcceptedSourceOrderReconciliation } from "./reconciliation-accepted";

/**
 * Every arrival order of the four evidence sources must converge on one
 * Purchase, Product, Expense, settlement, inventory row and linked mail. The
 * focused Gmail and photo browser journeys own acquisition, review and
 * navigation; this file drives their server writers across arrival orders.
 *
 * Each order costs ~2s of real writers, so the file runs the forward and the
 * reverse arrival order: every source arrives both first and last once.
 */
const EVIDENCE_SOURCES = ["gmail", "retailer", "photo", "csv"] as const;
type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];
const SOURCE_ORDERS: EvidenceSource[][] = [
  [...EVIDENCE_SOURCES],
  [...EVIDENCE_SOURCES].reverse(),
];

async function ensureMember(db: Database, actor: ActorContext) {
  const existing = await currentMemberLedgerParty(db, actor);
  if (existing) return existing;
  const party = await createFixtureWithContext(
    buildKernelContext(db, actor.userId),
    "ledgerParty",
    buildEntity("ledgerParty", {
      name: "Synthetic reviewer",
      kind: "member",
    }),
  );
  await setMemberLoginParty(
    db,
    actor.userId,
    parseShortcodeFor("ledgerParty", party.id),
    actor,
  );
  const member = await currentMemberLedgerParty(db, actor);
  if (!member) throw new Error("Reviewer member binding missing");
  return member;
}

/**
 * The member binding and the six reference entities every order needs. Each
 * order runs in its own clone of this world, so one token serves them all.
 */
const CONVERGENCE_TOKEN = "order";
async function seedConvergenceWorld(db: Database, actor: ActorContext) {
  // Writers under test drive describe jobs by hand, never automatic processing.

  const kernel = buildKernelContext(db, actor.userId);
  const member = await ensureMember(db, actor);
  const { vendor, account, card, location, category, productCategory } =
    await createConvergenceFixtures(
      (entity, overrides) =>
        createFixtureWithContext(
          kernel,
          entity,
          buildEntity(entity, overrides),
        ),
      member.shortcode,
      convergenceNames(CONVERGENCE_TOKEN),
    );
  return {
    member: { id: member.id, shortcode: member.shortcode },
    vendor: { id: vendor.id },
    location: { id: location.id },
    category: { id: category.id },
    productCategory: { id: productCategory.id },
    vendorId: await resolveOrThrow(db, "vendor", vendor.id),
    accountId: await resolveOrThrow(db, "vendorAccount", account.id),
    cardId: await resolveOrThrow(db, "financialAccount", card.id),
  };
}

async function createConvergenceHarness(ctx: TestDbContext) {
  const world = await ctx.fixture("convergence-world", seedConvergenceWorld);
  const { db, actor } = ctx;
  const token = CONVERGENCE_TOKEN;
  const database = getDb(db);
  const kernel = buildKernelContext(db, actor.userId);
  const names = convergenceNames(token);
  const { productName, orderId } = names;
  const {
    member,
    vendor,
    location,
    category,
    productCategory,
    vendorId,
    accountId,
    cardId,
  } = world;
  let bookedPurchaseCode: string | undefined;
  let retailerDone = false;
  let reconciliationFindingId: string | undefined;
  let productCode: string | undefined;

  /** Mirrors the product page's category PATCH, which goes through the kernel. */
  const readProduct = async () => {
    const [found] = await database
      .select({
        shortcode: schema.product.shortcode,
        categoryId: schema.product.categoryId,
      })
      .from(schema.product)
      .where(
        and(eq(schema.product.name, productName), notDeleted(schema.product)),
      )
      .limit(1);
    if (found && found.categoryId === null)
      await executeEntity(kernel, {
        action: "update",
        entity: "product",
        id: parseShortcodeFor("product", found.shortcode),
        data: {
          categoryId: parseShortcodeFor("productCategory", productCategory.id),
        },
      });
    productCode = found?.shortcode;
    return productCode;
  };

  let researchMail: Awaited<ReturnType<typeof ingestGmailEvidence>> | undefined;
  const gmail = async () => {
    researchMail = await ingestGmailEvidence(db, member.id, names);
  };

  async function retailer() {
    const run = await startImportRunFixture(db, {
      ledgerPartyId: member.id,
      vendorAccountId: accountId,
      trigger: "manual",
    });
    await readProduct();
    const admittedState = async () => ({
      purchases: await database.select().from(schema.purchase),
      expenses: await database.select().from(schema.expense),
      products: await database.select().from(schema.product),
      payments: await database.select().from(schema.purchasePaymentEvidence),
      allocations: await database
        .select()
        .from(schema.financialTransactionAllocation),
      bindings: await database.select().from(schema.importSourceProduct),
      attachments: await database.select().from(schema.entityAttachment),
      stock: await database.select().from(schema.inventoryEntry),
    });
    const before = bookedPurchaseCode ? await admittedState() : null;
    const beforeEvidence = await database
      .select()
      .from(schema.sourceOrderObservation);
    const committed = await importBrowserOrder(db, {
      runId: run.id,
      actor,
      ids: syntheticOrderIds(token),
      externalKey: `history:${orderId}`,
      checksum: sha256Hex(names.retailerHtml),
      extractionRevision: "synthetic-browser@1",
      candidate: names.retailerCandidate,
      targetPurchaseId: bookedPurchaseCode,
      resolveProduct: readProduct,
    });
    if (bookedPurchaseCode) {
      // A later itemization is observed until its money and identity are reviewed.
      expect(committed.items[0]?.outcome).toBe("conflict");
      expect(await admittedState()).toEqual(before);
      const observedEvidence = await database
        .select()
        .from(schema.sourceOrderObservation);
      expect(observedEvidence).toEqual(expect.arrayContaining(beforeEvidence));
      expect(observedEvidence).toHaveLength(beforeEvidence.length + 1);
      const detail = await loadRunDetail(db, run.publicId);
      const findings = detail.findings.filter(
        (finding) =>
          finding.status === "open" &&
          finding.proposedFix?.kind === "reconcile_source_order",
      );
      expect(findings).toHaveLength(1);
      reconciliationFindingId = findings[0]!.id;
      const current = await database
        .select(dollarExpenseColumns())
        .from(schema.expense)
        .where(
          and(
            eq(
              schema.expense.purchaseId,
              await resolveOrThrow(db, "purchase", bookedPurchaseCode),
            ),
            isNull(schema.expense.deletedAt),
          ),
        );
      expect(current).toHaveLength(1);
      expect(current[0]).toMatchObject({ cost: 42.5, productId: null });
    } else {
      expect(committed.items[0]?.outcome).toMatch(/created|updated|replayed/);
    }
    retailerDone = true;
    await readProduct();
  }

  async function photo() {
    const run = await startPhotoInventoryRun(db, {
      actorUserId: actor.userId,
      notes: `Synthetic occurrence ${token}`,
    });
    const runId = run.publicId;
    const photos = wardrobePhotos(token);
    const staged = await stagePhotoImport(db, {
      runId,
      items: photos.map(({ bytes: _bytes, position: _position, ...item }) => ({
        ...item,
        allowExactReuse: false,
      })),
    });
    const finalized = staged.items.map((item) => {
      if (item.kind !== "upload")
        throw new Error("Expected new upload for synthetic photo");
      const source = photos.find((entry) => entry.clientId === item.clientId);
      if (!source) throw new Error("Missing synthetic bytes");
      return {
        imageId: item.imageId,
        sha256: source.sha256,
        width: source.width,
        height: source.height,
        position: source.position,
      };
    });
    // The uploaded object is the only seam: R2 reads return the fixture bytes
    // the browser PUT, and real image inspection hashes and measures them.
    const bytesByKey = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const [index, entry] of finalized.entries()) {
      const [row] = await database
        .select({ key: schema.image.key })
        .from(schema.image)
        .where(eq(schema.image.shortcode, entry.imageId));
      if (!row) throw new Error("Staged image row missing");
      bytesByKey.set(row.key, Uint8Array.from(photos[index]!.bytes));
    }
    const result = await finalizePhotoRun(
      db,
      { runId, images: finalized },
      actor,
      {
        ...productionPhotoImportCommitPorts,
        getObject: async (key: string) =>
          new Response(bytesByKey.get(key) ?? null, {
            status: bytesByKey.has(key) ? 200 : 404,
          }),
      },
    );
    expect(result.finalized).toHaveLength(2);
    const imageIds = await Promise.all(
      finalized.map((entry) => resolveOrThrow(db, "image", entry.imageId)),
    );
    const jobs = await listDescribeImageJobs(db, imageIds);
    expect(jobs).toHaveLength(2);
    await completeDescribeImageJobs(
      db,
      jobs,
      `Synthetic own-item evidence for ${productName}`,
    );

    await readProduct();
    await proposePhotoGroups(db, buildCrudServices, {
      runId,
      groups: [
        shirtGroup(names, finalized, productCode, {
          locationId: location.id,
          categoryId: productCategory.id,
          ownerPartyId: member.shortcode,
        }),
      ],
    });
    // "Apply 1 selected item" sends the revision the review page loaded.
    const loaded = await listPhotoGroupProposals(db, runId);
    const approved = await approvePhotoGroupProposals(
      db,
      buildCrudServices,
      {
        runId,
        groupKeys: ["shirt"],
        expectedRevisions: loaded.proposals.map((proposal) => ({
          groupKey: proposal.groupKey,
          updatedAt: proposal.updatedAt,
        })),
      },
      actor,
    );
    expect(approved.results).toEqual([
      { groupKey: "shirt", outcome: "committed" },
    ]);
    const review = await listPhotoGroupProposals(db, runId);
    expect(
      review.proposals.filter((proposal) => proposal.state === "proposed"),
    ).toHaveLength(0);
    expect(review.proposals).toHaveLength(1);
    expect(review.unassignedImageIds).toEqual([]);
    productCode = review.proposals[0]?.committedProduct?.id;
    expect(productCode).toBeTruthy();
  }

  async function statement() {
    const { source, ...row } = names.sourceTransactionRecord;
    const recorded = await recordSourceTransactionRecords(
      db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source,
          label: token,
          fingerprint: token,
          rowCountDeclared: 1,
        },
        rows: [{ ...row, rowPosition: 1 }],
      }),
      actor,
    );
    const account = await database.query.financialAccount.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(schema.financialAccount.id, cardId)),
      },
    });
    const evidence = recorded.batchId
      ? (
          await database
            .select(sourceObservationColumns)
            .from(sourceObservationFrom)
            .where(eq(schema.sourceTransactionRecord.batchId, recorded.batchId))
        )[0]
      : undefined;
    if (!account || !evidence)
      throw new Error("Convergence card or evidence missing");
    await updateSourceTransactionRecords(
      db,
      {
        selector: { source, externalIds: [evidence.externalId] },
        data: {
          accountId: parseShortcodeFor("financialAccount", account.shortcode),
        },
      },
      actor,
    );
    await executeEntity(kernel, {
      action: "create",
      entity: "financialTransaction",
      data: buildEntity("financialTransaction", {
        accountId: parseShortcodeFor("financialAccount", account.shortcode),
        amount: 42.5,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-09-12",
        merchant: names.name,
        rawDescription: names.sourceTransactionRecord.rawDescription,
        sourceRefs: [{ source, externalId: evidence.chargeKey }],
      }),
    });
    const transaction = await database.query.financialTransaction.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              eq(schema.financialTransaction.accountId, cardId),
              notDeleted(schema.financialTransaction),
            ),
          ),
      },
    });
    if (!transaction) throw new Error("Imported statement transaction missing");
    const receipt = retailerDone
      ? await database.query.purchase.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(
                table,
                and(
                  eq(schema.purchase.vendorId, vendorId),
                  eq(schema.purchase.orderId, orderId),
                  notDeleted(schema.purchase),
                ),
              ),
          },
        })
      : undefined;
    if (retailerDone && !receipt)
      throw new Error("Reviewed retailer Purchase missing");
    const review = await previewFinancialBooking(
      db,
      financialBookingInput.parse({
        transactionId: transaction.shortcode,
        purchaseId: receipt?.shortcode,
        vendorId: vendor.id,
        spendingCategoryId: null,
        trade: "other",
      }),
    );
    expect(review.action).toBe(receipt ? "link_existing" : "create_aggregate");
    const booked = await commitFinancialBooking(db, review, actor);
    bookedPurchaseCode = booked.purchaseId;
    expect(booked.expenseId === null).toBe(Boolean(receipt));
  }

  async function settle() {
    await readProduct();
    if (!productCode) throw new Error("Reviewed photo Product missing");
    const stockBefore = await database.select().from(schema.inventoryEntry);
    const paymentsBefore = await database
      .select()
      .from(schema.purchasePaymentEvidence);
    const allocationsBefore = await database
      .select()
      .from(schema.financialTransactionAllocation);
    if (reconciliationFindingId) {
      const expenses = await database
        .select()
        .from(schema.expense)
        .where(
          and(
            eq(
              schema.expense.purchaseId,
              await resolveOrThrow(db, "purchase", bookedPurchaseCode!),
            ),
            isNull(schema.expense.deletedAt),
          ),
        );
      const review = await prepareSourceOrderReconciliation(
        db,
        {
          id: reconciliationFindingId,
          resolution: {
            kind: "replace_lines",
            expenseIds: expenses.map((row) =>
              parseShortcodeFor("expense", row.shortcode),
            ),
            lines: [
              {
                lineIndex: 0,
                expenseId: parseShortcodeFor("expense", expenses[0]!.shortcode),
                productId: parseShortcodeFor("product", productCode),
              },
            ],
          },
        },
        actor,
      );
      expect(review.spend).toEqual({ before: 42.5, after: 42.5, delta: 0 });
      const input = {
        id: reconciliationFindingId,
        action: "apply" as const,
        reviewedFingerprint: review.reviewedFingerprint,
      };
      expect(await resolveRunFinding(db, input, actor)).toMatchObject({
        status: "applied",
      });
      expect(await resolveRunFinding(db, input, actor)).toMatchObject({
        status: "applied",
      });
    }

    const [purchase] = await database
      .select()
      .from(schema.purchase)
      .where(
        and(
          eq(schema.purchase.vendorId, vendorId),
          eq(schema.purchase.orderId, orderId),
          notDeleted(schema.purchase),
        ),
      );
    if (!purchase) throw new Error("Imported settlement evidence missing");
    const [accepted] = await database
      .select()
      .from(acceptedOrders)
      .where(eq(acceptedOrders.purchaseId, purchase.id));
    const [line] = await database
      .select()
      .from(schema.expense)
      .where(
        and(
          eq(schema.expense.purchaseId, purchase.id),
          isNull(schema.expense.deletedAt),
        ),
      );
    if (!accepted || !line)
      throw new Error("Accepted retailer evidence missing");
    const title = accepted.extraction.candidate?.lines[0]?.title;
    if (!accepted.ledgerPartyId || !title)
      throw new Error("Missing source facts");
    const reason = "Synthetic source identity needs research";
    const finding = await publishRunFinding(db, {
      runId: accepted.runId,
      ledgerPartyId: accepted.ledgerPartyId,
      entityKind: "purchase",
      entityId: purchase.id,
      kind: "product_unresolved",
      summary: `Product resolution is required for “${title}”: ${reason}`,
      proposedFix: null,
      evidenceFingerprint: await sha256Hex(
        JSON.stringify({ observationId: accepted.id, lineIndex: 0, reason }),
      ),
    });
    const unrelated = await publishRunFinding(db, {
      runId: accepted.runId,
      ledgerPartyId: accepted.ledgerPartyId,
      entityKind: "purchase",
      entityId: purchase.id,
      kind: "product_unresolved",
      summary: `Product resolution is required for “${title}”: ${reason}`,
      proposedFix: null,
      evidenceFingerprint: "synthetic-unrelated-fingerprint",
    });
    const review = await prepareSourceOrderReconciliation(
      db,
      {
        sourceOrderId: accepted.id,
        resolution: {
          kind: "attach_only",
          lines: [
            {
              lineIndex: 0,
              expenseId: parseShortcodeFor("expense", line.shortcode),
              productId: parseShortcodeFor("product", productCode),
            },
          ],
        },
      },
      actor,
    );
    if (!("sourceOrderId" in review))
      throw new Error("Expected accepted-source review");
    const receipt = await commitAcceptedSourceOrderReconciliation(
      db,
      { sourceOrderId: accepted.id, resolution: review.resolution },
      actor,
    );
    expect(
      await commitAcceptedSourceOrderReconciliation(
        db,
        { sourceOrderId: accepted.id, resolution: review.resolution },
        actor,
      ),
    ).toMatchObject({ purchaseId: receipt.purchaseId, alreadyApplied: true });
    const [settledFinding] = await database
      .select()
      .from(schema.runFinding)
      .where(eq(schema.runFinding.id, finding.id));
    expect(settledFinding?.status).toBe("applied");
    expect(settledFinding?.resolutions).toHaveLength(1);
    const [unrelatedFinding] = await database
      .select()
      .from(schema.runFinding)
      .where(eq(schema.runFinding.id, unrelated.id));
    expect(unrelatedFinding?.status).toBe("pending");
    expect(await database.select().from(schema.inventoryEntry)).toEqual(
      stockBefore,
    );
    expect(
      await database.select().from(schema.purchasePaymentEvidence),
    ).toEqual(paymentsBefore);
    expect(
      await database.select().from(schema.financialTransactionAllocation),
    ).toEqual(allocationsBefore);

    if (!researchMail) throw new Error("Retained mail research missing");
    await researchMail(purchase.shortcode);
    // The accepted-source relationship projection publishes after the import transaction.
    await drainStoredDerived(db);
    // Exact-order mail links itself to the Purchase without a member click,
    // whichever of the mail and the Purchase arrived first.
    const emails = await emailScaffold.read(db, {
      filters: {
        purchaseId: parseShortcodeFor("purchase", purchase.shortcode),
      },
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 50 },
    });
    expect(
      emails.data
        .flatMap((item) => emailPurchaseLink.array().parse(item.purchaseLinks))
        .find((row) => row.purchaseId === purchase.shortcode)?.state,
    ).toBe("linked");
    expect(purchase.shortcode).toBe(bookedPurchaseCode);
    return { purchase, productCode };
  }

  return {
    sources: { gmail, retailer, photo, csv: statement },
    settle,
    projection: () =>
      convergenceProjection(db, names, {
        vendorId,
        cardId,
        memberId: member.id,
        categoryShortcode: category.id,
      }),
    productPhotos: (productShortcode: string) =>
      productPhotos(db, productShortcode),
    productName,
    orderId,
  };
}

// Each permutation drives four writers end to end (~2s on CI) and the last
// one has run 6–11s, so the 10s default flakes on slower runners.
describe("import order convergence", { timeout: 30_000 }, () => {
  const ctx = withTestDb();
  let queue: ReturnType<typeof captureBackgroundQueue>;
  // Seed outside the first order's test timeout.
  beforeAll(() =>
    ctx.prepareFixture("convergence-world", seedConvergenceWorld),
  );

  beforeEach(() => {
    // Background publishes are captured, not run inline: processing and
    // enrichment must not reach a model while the writers under test run.
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());

  it("keeps a settled accepted aggregate when only optional historical itemization remains", async () => {
    const harness = await createConvergenceHarness(ctx);
    await harness.sources.csv();
    await harness.sources.retailer();
    const q = repositoryQueries(ctx.db);
    const [charge] = await q.select().from(schema.financialTransaction);
    const [purchase] = await q.select().from(schema.purchase);
    const [aggregate] = await q.select().from(schema.expense);
    const [capture] = await q.select().from(schema.sourceOrderObservation);
    if (
      !charge ||
      !purchase?.date ||
      !aggregate ||
      !capture?.extraction.candidate ||
      !purchase.vendorId
    )
      throw new Error("Synthetic Purchase evidence is incomplete");
    await q
      .update(schema.sourceOrderObservation)
      .set({
        extraction: {
          ...capture.extraction,
          candidate: {
            ...capture.extraction.candidate,
            orderedAt: purchase.date,
          },
        },
      })
      .where(eq(schema.sourceOrderObservation.id, capture.id));
    const scope = { kind: "purchaseEvent", key: charge.id };
    const [owner] = await q
      .select({ naturalKey: recordKey.naturalKey })
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, scope.kind),
          eq(recordKey.scopeKey, scope.key),
          eq(recordKey.entityId, aggregate.id),
        ),
      );
    if (!owner) throw new Error("Synthetic aggregate has no booking owner");
    const [snapshot] = await q
      .insert(manualEntry)
      .values({
        entity: "expense",
        userId: ctx.actor.userId,
        payload: {
          purchaseEvent: scope.key,
          acceptedScope: scope,
          table: "Expense",
          naturalKey: owner.naturalKey,
          values: {
            purchaseId: purchase.id,
            lineBasis: "allocation",
            cost: String(aggregate.cost),
          },
        },
        createdAt: new Date(capture.createdAt.getTime() + 1_000),
      })
      .returning({ id: manualEntry.id });
    if (!snapshot) throw new Error("Synthetic snapshot was not recorded");
    await q.insert(factKey).values({
      key: `purchaseEvent:${scope.key}`,
      factKind: "manualEntry",
      factId: snapshot.id,
    });
    await q
      .insert(evidenceBinding)
      .values({
        scopeKind: scope.kind,
        scopeKey: `payment:${capture.id}`,
        factKind: "orderObservation",
        factId: capture.id,
        eventKey: scope.key,
        basis: "proven",
      })
      .onConflictDoUpdate({
        target: [
          evidenceBinding.factKind,
          evidenceBinding.factId,
          evidenceBinding.basis,
        ],
        set: {
          scopeKind: scope.kind,
          scopeKey: `payment:${capture.id}`,
          eventKey: scope.key,
        },
      });
    await q.insert(evidenceBinding).values({
      scopeKind: scope.kind,
      scopeKey: scope.key,
      factKind: "manualEntry",
      factId: snapshot.id,
      eventKey: aggregate.id,
      basis: "baseline",
    });
    const kernel = await productionKernel();
    const plan = async () => {
      const [computed] = await computeBatch(
        q,
        kernel.registry,
        kernel.registry.reconcilers.get(scope.kind)!,
        [scope],
        { db: ctx.db, locked: false, hideBaseline: true },
      );
      if (!computed?.desired)
        throw new Error("Synthetic approval failed to compute");
      return {
        ...difference(computed, { releaseBaseline: true }),
        gaps: computed.desired.gaps.map((gap) => gap.input),
      };
    };
    const setExpectation = (expectation: "required" | "not_expected") =>
      withKernelApply(null, async () =>
        q
          .update(schema.vendor)
          .set({ itemizationExpectation: expectation })
          .where(eq(schema.vendor.id, purchase.vendorId!)),
      );
    await setExpectation("required");
    const itemIdentity = "the reviewed Product identity for this accepted item";
    expect((await plan()).gaps).toContain(itemIdentity);
    await setExpectation("not_expected");
    expect((await plan()).gaps).toContain(itemIdentity);
    await q
      .delete(decision)
      .where(
        or(
          like(decision.field, "line:%"),
          inArray(decision.field, [
            "vendorAccountId",
            "defaultTrade",
            "purchaserId",
            "spendingCategoryId",
          ]),
        ),
      );
    expect(await plan()).toMatchObject({
      inserts: [],
      updates: [],
      removals: [],
      bindingsAdd: [],
      bindingsRemove: [],
      gaps: [],
    });
    const snapshotBinding = {
      fact: { kind: "manualEntry", id: snapshot.id },
      eventKey: aggregate.id,
      basis: "baseline",
    };
    const setOrderId = (orderId: string | null) =>
      withKernelApply(null, async () =>
        q
          .update(schema.purchase)
          .set({ orderId })
          .where(eq(schema.purchase.id, purchase.id)),
      );
    await setOrderId("SYN-DIFFERENT-ORDER");
    expect((await plan()).bindingsRemove).toContainEqual(snapshotBinding);
    await setOrderId(purchase.orderId);
    await q
      .update(schema.sourceOrderObservation)
      .set({ createdAt: new Date(capture.createdAt.getTime() + 2_000) })
      .where(eq(schema.sourceOrderObservation.id, capture.id));
    expect((await plan()).bindingsRemove).toContainEqual(snapshotBinding);
    await withKernelApply(null, async () =>
      q
        .update(schema.expense)
        .set({ lineBasis: "item_line" })
        .where(eq(schema.expense.id, aggregate.id)),
    );
    const [itemSnapshot] = await q
      .insert(manualEntry)
      .values({
        entity: "expense",
        userId: ctx.actor.userId,
        payload: {
          purchaseEvent: scope.key,
          acceptedScope: scope,
          table: "Expense",
          naturalKey: owner.naturalKey,
          values: {
            purchaseId: purchase.id,
            lineBasis: "item_line",
            cost: String(aggregate.cost),
          },
        },
        createdAt: new Date(capture.createdAt.getTime() + 3_000),
      })
      .returning({ id: manualEntry.id });
    if (!itemSnapshot) throw new Error("The item snapshot is missing");
    await q.insert(factKey).values({
      key: `purchaseEvent:${scope.key}`,
      factKind: "manualEntry",
      factId: itemSnapshot.id,
    });
    await q.insert(evidenceBinding).values(
      (["baseline", "proven"] as const).map((basis) => ({
        scopeKind: scope.kind,
        scopeKey: scope.key,
        factKind: "manualEntry",
        factId: itemSnapshot.id,
        eventKey: aggregate.id,
        basis,
      })),
    );
    await q
      .update(schema.sourceOrderObservation)
      .set({
        createdAt: capture.createdAt,
        extraction: {
          ...capture.extraction,
          candidate: {
            ...capture.extraction.candidate,
            orderedAt: purchase.date,
            printedGrandTotal: 41,
            lines: capture.extraction.candidate.lines.map((line, index) => ({
              ...line,
              amount: index === 0 ? 41 : 0,
            })),
          },
        },
      })
      .where(eq(schema.sourceOrderObservation.id, capture.id));
    const conflict = await plan();
    expect(conflict.gaps).toContain(
      "how the new source corresponds to recorded item spending",
    );
    expect(conflict.bindingsRemove).not.toContainEqual({
      fact: { kind: "manualEntry", id: itemSnapshot.id },
      eventKey: aggregate.id,
      basis: "proven",
    });

    const mapping = "how the new source corresponds to recorded item spending";
    // A priced source under another title restates the recorded item only
    // when amount, kind, Product, quantity and date all agree.
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic recorded shirt",
      brandId: purchase.vendorId,
    });
    await withKernelApply(null, async () =>
      q
        .update(schema.expense)
        .set({ productId: product.id, productQuantity: 1 })
        .where(eq(schema.expense.id, aggregate.id)),
    );
    const [item] = capture.extraction.candidate.lines;
    const printPriced = (
      quantity: number,
      productId: typeof product.id | null,
    ) =>
      q
        .update(schema.sourceOrderObservation)
        .set({
          productBindings: [{ lineIndex: 0, productId }],
          extraction: {
            ...capture.extraction,
            candidate: {
              ...capture.extraction.candidate!,
              orderedAt: purchase.date,
              lines: [
                { ...item!, title: "Synthetic retitled shirt", quantity },
                {
                  ...item!,
                  title: "Shipping",
                  lineKind: "shipping",
                  amount: 0,
                },
              ],
            },
          },
        })
        .where(eq(schema.sourceOrderObservation.id, capture.id));
    await printPriced(1, product.id);
    const proven = await plan();
    expect(proven.gaps).not.toContain(mapping);
    expect(proven).toMatchObject({ inserts: [], removals: [] });
    expect(proven.updates.map((row) => row.target.name)).not.toContain(
      "Expense",
    );
    await printPriced(2, product.id);
    expect((await plan()).gaps).toContain(mapping);
    await printPriced(1, null);
    expect((await plan()).gaps).toContain(mapping);

    // A total-only confirmation restates recorded priced items only when its
    // printed total equals their sum and no line decision says otherwise.
    const printUnpriced = (printedGrandTotal: number) =>
      q
        .update(schema.sourceOrderObservation)
        .set({
          extraction: {
            status: "needs_review",
            reason: "unpriced_itemization",
            detail: "The confirmation prints no item prices.",
            candidate: {
              ...capture.extraction.candidate!,
              orderedAt: purchase.date,
              printedGrandTotal,
              lines: capture.extraction.candidate!.lines.map((line) => ({
                ...line,
                amount: null,
              })),
            },
          },
        })
        .where(eq(schema.sourceOrderObservation.id, capture.id));
    await printUnpriced(41);
    expect((await plan()).gaps).toContain(mapping);
    await printUnpriced(Number(aggregate.cost) / 100);
    const restated = await plan();
    expect(restated.gaps).not.toContain(mapping);
    expect(restated).toMatchObject({ inserts: [], removals: [] });
    expect(restated.updates.map((row) => row.target.name)).not.toContain(
      "Expense",
    );
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${scope.key}`,
        field: "line:0",
        value: { kind: "expense_only" },
        scopes: [scope],
      },
    ]);
    expect((await plan()).gaps).toContain(mapping);

    // A release keeps a solely accepted order it cannot read and the payment
    // whose evidence names that order; nothing else it cannot read.
    const [claim] = await q.select().from(schema.importSourceClaim).limit(1);
    if (!claim) throw new Error("Synthetic source claim is missing");
    await q
      .update(schema.sourceOrderObservation)
      .set({ sourceClaimId: claim.id, purchaseId: purchase.id })
      .where(eq(schema.sourceOrderObservation.id, capture.id));
    const [legacy] = await q
      .insert(schema.purchasePaymentEvidence)
      .values({
        purchaseId: purchase.id,
        sourceClaimId: claim.id,
        amountMinor: charge.amount,
        evidenceIndex: 42,
      })
      .returning({ id: schema.purchasePaymentEvidence.id });
    if (!legacy) throw new Error("Synthetic legacy payment is missing");
    const [payment, unrelated] = await q
      .insert(schema.purchasePaymentEvidence)
      .values(
        [capture.id, null].map((orderObservationId, evidenceIndex) => ({
          purchaseId: null,
          orderObservationId,
          amountMinor: charge.amount,
          evidenceIndex,
        })),
      )
      .returning({ id: schema.purchasePaymentEvidence.id });
    if (!payment || !unrelated)
      throw new Error("Synthetic payment evidence was not recorded");
    const baseline = (kind: string, id: string, eventKey: string) => ({
      fact: { kind, id },
      eventKey,
      basis: "baseline" as const,
    });
    const bank = `bank:${scope.key}`;
    const accepted = [
      baseline("orderObservation", capture.id, scope.key),
      baseline("retainedPayment", payment.id, bank),
      baseline("retainedPayment", legacy.id, bank),
    ];
    const strangers = [
      baseline("retainedPayment", unrelated.id, bank),
      baseline("retainedPayment", crypto.randomUUID(), bank),
    ];
    const bind = (
      rows: Omit<Binding, "scope">[],
      scopeKey: string = scope.key,
    ) =>
      q.insert(evidenceBinding).values(
        rows.map(({ fact, eventKey, basis }) => ({
          scopeKind: scope.kind,
          scopeKey,
          factKind: fact.kind,
          factId: fact.id,
          eventKey,
          basis,
        })),
      );
    await q
      .delete(evidenceBinding)
      .where(
        inArray(evidenceBinding.factKind, [
          "orderObservation",
          "retainedPayment",
        ]),
      );
    await bind([...accepted, ...strangers]);
    await q
      .update(schema.sourceOrderObservation)
      .set({
        extraction: { status: "unreadable", detail: "Synthetic unreadable" },
      })
      .where(eq(schema.sourceOrderObservation.id, capture.id));
    const unread = await plan();
    expect(unread).toMatchObject({ inserts: [], updates: [], removals: [] });
    for (const binding of accepted)
      expect(unread.bindingsRemove).not.toContainEqual(binding);
    expect(unread.bindingsRemove).toEqual(expect.arrayContaining(strangers));
    await q.delete(evidenceBinding).where(
      inArray(
        evidenceBinding.factId,
        strangers.map(({ fact }) => fact.id),
      ),
    );

    // The version sweep meets a stored proposal in either arrival order.
    const reconciler = kernel.registry.reconcilers.get(scope.kind)!;
    const sweep = kernel.registry.passes.get("version.sweep")!;
    const proposals = () =>
      q.select().from(drift).where(eq(drift.scopeKey, scope.key));
    const state = async () =>
      (
        await q
          .select()
          .from(scopeState)
          .where(eq(scopeState.scopeKey, scope.key))
      )[0]!;
    const bindings = () =>
      q
        .select()
        .from(evidenceBinding)
        .orderBy(
          evidenceBinding.factKind,
          evidenceBinding.factId,
          evidenceBinding.basis,
        );
    const sweepStored = async () => {
      await kernel.run(ctx.db, { budgetMs: 20_000 });
      await q.delete(drift).where(eq(drift.scopeKey, scope.key));
      await q.insert(drift).values({
        scopeKind: scope.kind,
        scopeKey: scope.key,
        version: reconciler.version - 1,
        rules: "synthetic-older-rules",
        proposalHash: "synthetic-stored-proposal",
        inputsHash: "synthetic-inputs",
        difference: {},
        askCount: 0,
      });
      await q
        .update(scopeState)
        .set({
          rules: "synthetic-older-rules",
          gaps: [
            heldBaselineGap(scope, "synthetic-stored-proposal"),
            ...(await state()).gaps.filter((gap) => !isDriftGap(gap)),
          ],
        })
        .where(eq(scopeState.scopeKey, scope.key));
      await kernel.startPass(ctx.db, sweep, { revive: true });
      const registry = {
        ...kernel.registry,
        passes: new Map([[sweep.name, sweep]]),
      };
      while (await runOnePass(ctx.db, registry));
    };
    const rival = {
      fact: accepted[0]!.fact,
      eventKey: `bank:${crypto.randomUUID()}`,
      basis: "proven" as const,
    };
    const wake = async () => {
      const dirtied = await kernel.raiseKeys(
        q,
        [bindingFactKey(rival.fact)],
        "synthetic rival proof",
      );
      expect(dirtied.count).toBeGreaterThan(0);
      await kernel.run(ctx.db, { budgetMs: 20_000 });
    };
    const releases = async () =>
      (await proposals()).map(
        (row) =>
          (row.difference as { bindings: { remove: unknown[] } }).bindings
            .remove,
      );
    await kernel.reconcileNow(ctx.db, [scope]);
    const acceptedBindings = await bindings();
    const settled = async () => {
      expect(await proposals()).toEqual([]);
      expect(await bindings()).toEqual(acceptedBindings);
      expect(await state()).toMatchObject({
        rules: reconciler.rules,
        gaps: [{ input: "readable order details", actor: "agent" }],
      });
    };

    // Another proof of the order arrives first: the release stays reviewable.
    await bind([rival], "payment:synthetic-other");
    await sweepStored();
    expect(await releases()).toEqual([expect.arrayContaining(accepted)]);
    // Withdrawing it wakes the owner, which retires the proposal.
    await q
      .delete(evidenceBinding)
      .where(eq(evidenceBinding.eventKey, rival.eventKey));
    await wake();
    await settled();

    // The proposal arrives first: the sweep retires it, and so does a replay.
    for (let run = 0; run < 2; run++) {
      await sweepStored();
      await settled();
    }
    // A later proof of the order wakes the owner, whose accepted baseline
    // still outranks it; the next sweep restores the review.
    await bind([rival], "payment:synthetic-other");
    await wake();
    expect(await proposals()).toEqual([]);
    await sweepStored();
    expect(await releases()).toEqual([expect.arrayContaining(accepted)]);
  });

  it.each(SOURCE_ORDERS.map((order) => [order]))(
    "Gmail, retailer, own photos and statement converge: %j",
    async (order) => {
      const token = CONVERGENCE_TOKEN;
      const harness = await createConvergenceHarness(ctx);
      for (const source of order) await harness.sources[source]();
      const result = await harness.settle();
      expect(await harness.projection()).toEqual({
        purchases: 1,
        products: 1,
        expenses: 1,
        categorizedExpenses: 1,
        productLines: 1,
        settledPurchases: 1,
        spend: 4250,
        transactions: 1,
        settlement: 4250,
        inventory: 1,
        ownedQuantity: 1,
        observations: 1,
        matchedObservations: 1,
        mail: 1,
        linkedMail: 1,
      });
      expect(result.purchase.orderId).toBe(harness.orderId);
      if (!result.productCode) throw new Error("No reviewed Product identity");
      const [product] = await getDb(ctx.db)
        .select({ name: schema.product.name })
        .from(schema.product)
        .where(eq(schema.product.shortcode, result.productCode));
      expect(product?.name).toBe(harness.productName);
      expect(await harness.productPhotos(result.productCode)).toEqual([
        { filename: `${token}-label.png`, purpose: "label" },
        { filename: `${token}-shirt.png`, purpose: "item" },
      ]);
      const q = repositoryQueries(ctx.db);
      const [proof] = await q
        .select({
          factId: evidenceBinding.factId,
          eventKey: evidenceBinding.eventKey,
        })
        .from(evidenceBinding)
        .innerJoin(
          recordKey,
          and(
            eq(recordKey.scopeKind, "purchaseEvent"),
            eq(recordKey.scopeKey, evidenceBinding.eventKey),
            eq(recordKey.entity, "purchase"),
            isNull(recordKey.rejectedAt),
            isNull(recordKey.mergedAt),
          ),
        )
        .where(
          and(
            eq(evidenceBinding.factKind, "orderObservation"),
            eq(evidenceBinding.basis, "proven"),
            like(evidenceBinding.scopeKey, "payment:%"),
          ),
        )
        .limit(1);
      if (!proof) throw new Error("The settled order has no payment proof");
      const scope = { kind: "purchaseEvent", key: proof.eventKey };
      const fact = { kind: "orderObservation", id: proof.factId };
      const [allocation] = await q
        .select()
        .from(schema.financialTransactionAllocation)
        .where(
          eq(
            schema.financialTransactionAllocation.purchaseId,
            result.purchase.id,
          ),
        );
      if (!allocation) throw new Error("The settled order has no allocation");
      const [paymentEvidence] = await q
        .insert(schema.purchasePaymentEvidence)
        .values({
          purchaseId: result.purchase.id,
          orderObservationId: proof.factId,
          evidenceIndex: 0,
          amountMinor: allocation.amountMinor,
        })
        .returning({ id: schema.purchasePaymentEvidence.id });
      if (!paymentEvidence)
        throw new Error("The payment evidence was not seeded");
      const payment = {
        factKind: "retainedPayment",
        factId: paymentEvidence.id,
        eventKey: `bank:${allocation.transactionId}`,
        scopeKind: scope.kind,
        scopeKey: `payment:amount:USD:${allocation.amountMinor}`,
      };
      const paymentFact = { kind: payment.factKind, id: payment.factId };
      await q.insert(evidenceBinding).values([
        {
          factKind: fact.kind,
          factId: fact.id,
          basis: "baseline",
          eventKey: scope.key,
          scopeKind: scope.kind,
          scopeKey: scope.key,
        },
        {
          factKind: payment.factKind,
          factId: payment.factId,
          basis: "baseline",
          eventKey: payment.eventKey,
          scopeKind: scope.kind,
          scopeKey: scope.key,
        },
        { ...payment, basis: "proven" },
        { ...payment, basis: "decision" },
      ]);
      let retainedProduct = parseShortcodeFor("product", result.productCode);
      if (order[0] === "gmail") {
        const survivor = await createFixtureWithContext(
          buildKernelContext(ctx.db, ctx.actor.userId),
          "product",
          buildEntity("product", { name: "Synthetic surviving Product" }),
        );
        const survivorCode = parseShortcodeFor("product", survivor.id);
        await mergeProducts(
          ctx.db,
          { keepId: survivorCode, mergeIds: [retainedProduct] },
          ctx.actor,
        );
        retainedProduct = survivorCode;
      }
      const [historicalItem] = await withKernelApply(null, async () => {
        return q
          .update(schema.expense)
          .set({ productQuantity: null })
          .where(eq(schema.expense.purchaseId, result.purchase.id))
          .returning({
            id: schema.expense.id,
            productId: schema.expense.productId,
          });
      });
      expect(historicalItem?.productId).toBe(
        await resolveOrThrow(ctx.db, "product", retainedProduct),
      );

      const { registry } = await productionKernel();
      const reconciler = registry.reconcilers.get(scope.kind)!;
      const previewOrder = () =>
        computeBatch(q, registry, reconciler, [scope], {
          db: ctx.db,
          locked: false,
          hideBaseline: true,
        });
      let unsnapshottedQuantity: unknown;
      if (order[0] === "gmail") {
        if (!historicalItem) throw new Error("The accepted Expense is missing");
        const [itemOwner] = await q
          .select({ naturalKey: recordKey.naturalKey })
          .from(recordKey)
          .where(
            and(
              eq(recordKey.scopeKind, scope.kind),
              eq(recordKey.scopeKey, scope.key),
              eq(recordKey.entityId, historicalItem.id),
            ),
          );
        if (!itemOwner) throw new Error("The accepted item has no owner");
        const observations = await q
          .select()
          .from(schema.sourceOrderObservation);
        const snapshotAt = new Date(
          Math.max(...observations.map((row) => row.createdAt.getTime())) +
            1_000,
        );
        for (const { id, extraction } of observations) {
          if (!extraction.candidate) continue;
          await q
            .update(schema.sourceOrderObservation)
            .set({
              extraction: {
                ...extraction,
                candidate: {
                  ...extraction.candidate,
                  lines: extraction.candidate.lines.map((line) => ({
                    ...line,
                    quantity: 2,
                  })),
                },
              },
            })
            .where(eq(schema.sourceOrderObservation.id, id));
        }
        const [unsnapshotted] = await previewOrder();
        if (!unsnapshotted?.desired)
          throw new Error("The source quantity preview failed");
        unsnapshottedQuantity = difference(unsnapshotted, {
          releaseBaseline: true,
        }).updates.find((row) => row.id === historicalItem.id)?.set
          .productQuantity;

        const [itemSnapshot] = await q
          .insert(manualEntry)
          .values({
            entity: "expense",
            userId: ctx.actor.userId,
            payload: {
              purchaseEvent: scope.key,
              acceptedScope: scope,
              table: "Expense",
              naturalKey: itemOwner.naturalKey,
              values: { lineBasis: "item_line", productQuantity: null },
            },
            createdAt: snapshotAt,
          })
          .returning({ id: manualEntry.id });
        if (!itemSnapshot)
          throw new Error("The accepted stock snapshot is missing");
        await q.insert(factKey).values({
          key: `purchaseEvent:${scope.key}`,
          factKind: "manualEntry",
          factId: itemSnapshot.id,
        });
        await q.insert(evidenceBinding).values(
          (["baseline", "proven"] as const).map((basis) => ({
            factKind: "manualEntry",
            factId: itemSnapshot.id,
            basis,
            eventKey: historicalItem.id,
            scopeKind: scope.kind,
            scopeKey: scope.key,
          })),
        );
      }
      expect(unsnapshottedQuantity).toBe(order[0] === "gmail" ? 2 : undefined);
      const [preview] = await previewOrder();
      if (!preview?.desired) throw new Error("The order Drift preview failed");
      expect(preview.desired.keptBaselineBindings).toContainEqual({
        fact,
        eventKey: scope.key,
      });
      const proposal = difference(preview, { releaseBaseline: true });
      expect(proposal.bindingsRemove).not.toContainEqual({
        fact,
        eventKey: scope.key,
        basis: "baseline",
      });
      expect(
        proposal.updates.find((row) => row.id === historicalItem?.id)?.set
          .productQuantity,
      ).toBeUndefined();
      expect(
        proposal.bindingsRemove.filter(
          (binding) => binding.fact.kind === "manualEntry",
        ),
      ).toEqual([]);
      expect(preview.desired.keptBaselineBindings).toContainEqual({
        fact: paymentFact,
        eventKey: payment.eventKey,
      });
      await q
        .update(evidenceBinding)
        .set({ eventKey: `bank:${crypto.randomUUID()}` })
        .where(
          and(
            eq(evidenceBinding.factKind, payment.factKind),
            eq(evidenceBinding.factId, payment.factId),
            eq(evidenceBinding.basis, "decision"),
          ),
        );
      const [differentMovement] = await previewOrder();
      expect(differentMovement?.desired?.keptBaselineBindings).toContainEqual({
        fact,
        eventKey: scope.key,
      });

      expect(
        differentMovement?.desired?.keptBaselineBindings,
      ).not.toContainEqual({
        fact: paymentFact,
        eventKey: payment.eventKey,
      });
      await q
        .delete(evidenceBinding)
        .where(
          and(
            eq(evidenceBinding.factKind, payment.factKind),
            eq(evidenceBinding.factId, payment.factId),
            eq(evidenceBinding.basis, "decision"),
          ),
        );
      await q
        .update(evidenceBinding)
        .set({ eventKey: "order:synthetic:different-owner" })
        .where(
          and(
            eq(evidenceBinding.factKind, fact.kind),
            eq(evidenceBinding.factId, fact.id),
            eq(evidenceBinding.basis, "proven"),
          ),
        );
      const [changed] = await computeBatch(
        q,
        registry,
        registry.reconcilers.get(scope.kind)!,
        [scope],
        { db: ctx.db, locked: false, hideBaseline: true },
      );
      expect(changed?.desired?.keptBaselineBindings).not.toContainEqual({
        fact,
        eventKey: scope.key,
      });
    },
  );
});
