import { userId } from "@cubby/schemas/identifiers";
import {
  CAPTURE_PRODUCT_KIND,
  productCaptureResult,
} from "@cubby/schemas/product-capture-research";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { readActivitySince } from "~/domains/observability/server/repo/activity-digest";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import { readRecordHops } from "~/domains/observability/server/repo/record-trace-hops";
import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { recordRepairWrite } from "~/domains/retailer-capture/server/repo/repair-writes";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { unwrapDb } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  financialTransactionAllocation,
  importPreparedOrder,
  ledgerParty,
  productCatalogLookup,
  qualitySnapshot,
  runOperation,
  sourceOrderObservation,
  sourceTransactionRecord,
  user,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { buildOperatorBaseline } from "~/server/generic/entity-report/repo/operator-baseline";
import {
  insertManyWithShortcode,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import { jsonSnapshot } from "~/server/lib/canonical-json";

const ctx = withTestDb();

function makeItemizationReceipt(params: {
  receiptRef: string;
  runId: string;
  observationId: string;
  commandId: string | null;
  claimModel: string | null;
  mailEmailId?: string | null;
  vendorId: string;
}) {
  return {
    receiptRef: params.receiptRef,
    runId: params.runId,
    requestKey: `req:${params.receiptRef}`,
    requestDigest: `dig:${params.receiptRef}`,
    expenseShortcodes: [],
    purchaseBefore: {
      orderId: null,
      statedTotalMinor: null,
      vendorAccountId: null,
      date: null,
      purchaserOverrideId: null,
      notes: null,
    },
    retiredExpenseIds: [],
    retiredAttributionIds: [],
    createdExpenseIds: [],
    createdAliasIds: [],
    pageRef: params.commandId ? "page-1" : null,
    commandId: params.commandId,
    mail: params.mailEmailId
      ? { emailId: params.mailEmailId, checksum: "mail-sum-1" }
      : null,
    closedQuestions: [],
    claimModel: params.claimModel,
    readerModel: "synthetic-reader",
    readingDigest: "reading-1",
    includedDiscount: null,
    generation: "gen-1",
    observationId: params.observationId,
    observationWasLinked: false,
    heldCopies: [],
    closedReviews: [],
    effectiveVendorId: params.vendorId,
    orderSubjects: [],
    decisionsBefore: [],
    beforeDigest: "before-1",
    afterDigest: "after-1",
    partIds: [],
  };
}

async function insertObservation(params: {
  purchaseId: string;
  vendorId: string;
  ledgerPartyId: string | null;
  runId?: string | null;
  emailId?: string | null;
  route?:
    | "order_export"
    | "browser_capture"
    | "pi_browser_read"
    | "agent_page"
    | "message_receipt"
    | null;
  externalKey: string;
  createdAt: Date;
}) {
  const [obs] = await repositoryQueries(ctx.db)
    .insert(sourceOrderObservation)
    .values({
      orderKey: params.externalKey,
      ledgerPartyId: params.ledgerPartyId as never,
      sourceKind: params.emailId ? "mail_message" : "vendor_export",
      sourceExternalKey: params.externalKey,
      checksum: await sha256Hex(`chk:${params.externalKey}`),
      contentFingerprint: await sha256Hex(`fp:${params.externalKey}`),
      productBindings: { lines: [] } as never,
      route: params.route ?? null,
      emailId: (params.emailId ?? null) as never,
      runId: (params.runId ?? null) as never,
      purchaseId: params.purchaseId as never,
      vendorId: params.vendorId as never,
      extraction: {
        status: "extracted",
        candidate: {
          orderId: "ORD-SYNTH",
          date: "2026-05-01",
          total: 25,
          vendorName: "Synthetic Vendor",
          lines: [],
        },
      } as never,
      createdAt: params.createdAt,
    })
    .returning();
  return obs!;
}

async function insertCommand(params: {
  runId: string;
  ledgerPartyId: string;
  userId: string;
  piTaskId: string;
}) {
  const [cmd] = await repositoryQueries(ctx.db)
    .insert(browserAgentCommand)
    .values({
      runId: params.runId as never,
      ledgerPartyId: params.ledgerPartyId as never,
      userId: params.userId as never,
      generation: "gen-1",
      piTaskId: params.piTaskId,
      kind: "read",
      url: "https://store.example.test/orders/1",
      expectedHost: "store.example.test",
      status: "completed",
      expiresAt: new Date("2026-06-01T00:00:00.000Z"),
    })
    .returning();
  return cmd!;
}

async function insertRun(params: {
  purpose:
    | "mail_import"
    | "purchase_repair"
    | "member_session"
    | "product_enrichment";
  trigger: "scheduled" | "manual";
  cause?: "scheduled" | "member_request";
  actorName: string;
  actorUserId: typeof ctx.actor.userId;
  actorEmail: string;
  party: { id: typeof ledgerParty.$inferSelect.id; shortcode: string };
  createdAt?: Date;
  endedAt?: Date;
  status?: "completed" | "running";
  input?: Record<string, unknown>;
}) {
  return insertFieldsFixture(ctx.db, "run", {
    purpose: params.purpose,
    trigger: params.trigger,
    cause: params.cause,
    actorName: params.actorName,
    actorUserId: params.actorUserId,
    actorEmail: params.actorEmail,
    ledgerPartyId: params.party.id,
    actorLedgerPartyShortcode: params.party.shortcode,
    coordinatorModel:
      params.purpose === "member_session" ? null : "synthetic-pi",
    input: params.input as never,
    createdAt: params.createdAt,
    endedAt: params.endedAt,
    status: params.status ?? "completed",
  });
}

async function insertOtherMember() {
  const otherUserId = userId.parse("synthetic-other-member");
  await repositoryQueries(ctx.db)
    .insert(user)
    .values({
      id: otherUserId,
      name: "Other Member",
      email: "other@example.test",
      emailVerified: true,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
  const party = await insertWithShortcode(ctx.db, "ledgerParty", {
    name: "Other Party",
    kind: "member",
    userId: otherUserId,
  });
  return { userId: otherUserId, party };
}

describe("recordTrace hops and fieldHops", () => {
  it("reports completed Capture results without exposing private research details", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    const expected = {
      sign_in: "Waiting for store sign-in",
      challenge: "Store check required",
      timeout: "Store page timed out",
      identity: "Account unconfirmed",
      unresolved: "Details still missing",
      stale_source: "Access or evidence changed",
      verified: "Evidence saved",
    } satisfies Record<(typeof productCaptureResult.options)[number], string>;
    const cases = [
      ...productCaptureResult.options.map((result) => ({
        result,
        runStatus: "completed" as const,
        label: expected[result],
      })),
      {
        result: "synthetic-private-result",
        runStatus: "completed",
        label: "Run ended",
      },
      { result: undefined, runStatus: "completed", label: "Run ended" },
      {
        result: productCaptureResult.enum.verified,
        runStatus: "running",
        label: "Running",
      },
    ] as const;

    const expectedResearch = new Map<string, [string, string]>();
    for (const [index, { result, runStatus, label }] of cases.entries()) {
      const product = await insertFieldsFixture(ctx.db, "product", {
        name: `Synthetic research product ${index}`,
      });
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Synthetic receipt line",
        lineKind: "principal",
        costType: "services",
        purchaseId: purchase.id,
        productId: product.id,
      });
      const run = await insertRun({
        purpose: "product_enrichment",
        trigger: "scheduled",
        status: runStatus,
        actorName: "Cubby",
        actorUserId: ctx.actor.userId,
        actorEmail: "sample@example.test",
        party,
        input: {
          kind: CAPTURE_PRODUCT_KIND,
          productId: product.id,
          result,
          orderNumber: "synthetic-private-order",
          directUrl: "https://store.example.test/synthetic-private-path",
        },
      });
      expectedResearch.set(product.shortcode, [label, run.shortcode]);
    }

    const trace = await readRecordTrace(ctx.db, purchase.shortcode, party.id);
    const catalog = trace.purchaseEvidence?.catalog ?? [];
    expect(
      new Map(
        catalog.map(({ product, research }) => [
          product.shortcode,
          [research?.status, research?.run.shortcode],
        ]),
      ),
    ).toEqual(expectedResearch);
    expect(JSON.stringify(trace.purchaseEvidence)).not.toContain(
      "synthetic-private-",
    );
  });

  it("suppresses older research when a newer status can fall outside the read", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    const older = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic older research",
    });
    const recent = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic recent research",
    });
    const boundary = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic research at the cutoff",
    });
    const unrelated = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic unrelated product",
    });
    for (const product of [older, boundary, recent]) {
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Synthetic receipt line",
        lineKind: "principal",
        costType: "services",
        purchaseId: purchase.id,
        productId: product.id,
      });
    }

    const start = Date.parse("2026-05-04T12:00:00Z");
    const researchRun = (
      product: Pick<typeof older, "id" | "name" | "shortcode">,
      status: "failed" | "completed",
      seconds: number,
    ) => ({
      purpose: "purchase_repair" as const,
      trigger: "scheduled" as const,
      actorName: "Cubby",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      ledgerPartyId: party.id,
      actorLedgerPartyShortcode: party.shortcode,
      coordinatorModel: "synthetic-pi",
      createdAt: new Date(start + seconds * 1_000),
      input: {
        kind: "included_product_research" as const,
        targetKind: "product" as const,
        mode: "investigate" as const,
        productId: product.id,
        productShortcode: product.shortcode,
        productName: product.name ?? "Synthetic product",
        publicResearch: true as const,
        vendorId: vendor.id,
        initialUrl: null,
        allowedOrigins: [],
      },
      status,
    });
    const [, , , latest] = await insertManyWithShortcode(ctx.db, "run", [
      researchRun(older, "failed", 0),
      researchRun(older, "completed", 1),
      researchRun(boundary, "failed", 1),
      researchRun(recent, "failed", 130),
      ...Array.from({ length: 128 }, (_, index) =>
        researchRun(unrelated, "completed", index + 2),
      ),
    ]);

    const trace = await readRecordTrace(ctx.db, purchase.shortcode, party.id);
    const catalog = trace.purchaseEvidence?.catalog ?? [];
    expect(catalog).toHaveLength(3);
    for (const product of [older, boundary]) {
      expect(
        catalog.find((entry) => entry.product.shortcode === product.shortcode)
          ?.research,
      ).toBeUndefined();
    }
    expect(
      catalog.find((entry) => entry.product.shortcode === recent.shortcode)
        ?.research?.run.shortcode,
    ).toBe(latest!.shortcode);
  });

  it("times only the original email identified by the purchase-specific commit item", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const at = (time: string) => new Date(`2026-05-04T${time}.000Z`);
    const run = await insertRun({
      purpose: "mail_import",
      trigger: "scheduled",
      actorName: "Cubby",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
      createdAt: at("12:00:15"),
      endedAt: at("12:09:00"),
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      runId: run.id,
      createdAt: at("12:00:40"),
    });
    const q = repositoryQueries(ctx.db);
    const addMail = async (
      key: string,
      received: string,
      captured: string,
      accepted: string,
    ) => {
      const email = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: party.id,
        runId: run.id,
        provider: "gmail",
        mailboxId: "synthetic-receipt-mailbox",
        messageId: key,
        checksum: await sha256Hex(`chk:${key}`),
        status: "completed",
        subject: "Synthetic receipt",
        receivedAt: at(received),
        createdAt: at(captured),
      });
      const observation = await insertObservation({
        purchaseId: purchase.id,
        vendorId: vendor.id,
        ledgerPartyId: party.id,
        runId: run.id,
        emailId: email.id,
        externalKey: key,
        createdAt: at(accepted),
      });
      return { email, observation };
    };
    const original = await addMail(
      "synthetic-original",
      "12:00:10",
      "12:00:20",
      "12:00:41",
    );
    await addMail("synthetic-later", "12:00:12", "12:02:00", "12:02:01");
    const item = {
      purchaseId: purchase.shortcode,
      stableOrderId: "synthetic-order",
      outcome: "created",
    };
    await q.insert(importPreparedOrder).values({
      runId: run.id,
      vendorId: vendor.id,
      prepareOperationId: "synthetic-prepare",
      itemOperationId: item.stableOrderId,
      stableOrderId: item.stableOrderId,
      sourceKind: "mail_message",
      sourceExternalKey: original.observation.sourceExternalKey,
      sourceChecksum: original.observation.checksum,
      evidenceChecksum: "synthetic-extraction",
      extractionRevision: "synthetic-revision",
      extraction: original.observation.extraction,
      targetFingerprint: "synthetic-target",
      evidenceFingerprint: "synthetic-evidence",
      createdAt: at("12:00:30"),
    });
    const [commit] = await q
      .insert(runOperation)
      .values({
        runId: run.id,
        operationId: "synthetic-commit",
        inputFingerprint: "synthetic-input",
        kind: "commit_purchase_import",
        state: "completed",
        completedAt: at("12:00:45"),
        result: {
          items: [
            item,
            {
              purchaseId: "PUR-0BAD",
              stableOrderId: "synthetic-sibling",
              outcome: "created",
            },
          ],
        },
      })
      .returning();
    const trace = await readRecordTrace(ctx.db, purchase.shortcode, party.id);
    expect(trace.purchaseEvidence?.elapsed).toMatchObject({
      email: { shortcode: original.email.shortcode },
      emailToBookedMs: 30_000,
      captureToBookedMs: 20_000,
    });
    expect(trace.purchaseEvidence?.intake).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "import_committed",
          at: "2026-05-04T12:00:45.000Z",
        }),
        expect.objectContaining({
          kind: "import_run_completed",
          at: "2026-05-04T12:09:00.000Z",
        }),
      ]),
    );
    await q
      .update(runOperation)
      .set({ result: { items: [item, item] } })
      .where(eq(runOperation.id, commit!.id));
    const ambiguous = await readRecordTrace(
      ctx.db,
      purchase.shortcode,
      party.id,
    );
    expect(ambiguous.purchaseEvidence?.elapsed).toBeUndefined();
    expect(
      ambiguous.purchaseEvidence?.intake.some(
        ({ kind }) => kind === "import_committed",
      ),
    ).toBe(false);
  });

  it("projects distinct intake times and safe catalog states for the purchase's visible lines", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const other = await insertOtherMember();
    const at = (time: string) => new Date(`2026-05-04T${time}.000Z`);
    const run = await insertRun({
      purpose: "mail_import",
      trigger: "scheduled",
      actorName: "Cubby",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
      createdAt: at("12:00:30"),
    });
    const orderEmail = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      runId: run.id,
      provider: "gmail",
      mailboxId: "synthetic-receipt-mailbox",
      messageId: "synthetic-intake-message",
      checksum: "synthetic-intake-checksum",
      status: "completed",
      subject: "Synthetic private receipt",
      receivedAt: at("12:00:10"),
      createdAt: at("12:00:20"),
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      runId: run.id,
      createdAt: at("12:00:40"),
    });
    await insertObservation({
      purchaseId: purchase.id,
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      runId: run.id,
      emailId: orderEmail.id,
      externalKey: "synthetic-intake-observation",
      createdAt: at("12:00:35"),
    });
    const [retry, waiting, gapOnly, unlinked] = await Promise.all(
      ["Retry", "Waiting", "Gap only", "Unlinked"].map((name, index) =>
        insertFieldsFixture(ctx.db, "product", {
          name: `Synthetic ${name}`,
          createdAt: at(`12:01:0${index}`),
        }),
      ),
    );
    for (const product of [retry!, retry!, waiting!, gapOnly!]) {
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Synthetic order line",
        lineKind: "principal",
        costType: "services",
        purchaseId: purchase.id,
        productId: product.id,
      });
    }
    await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic retired line",
      lineKind: "principal",
      costType: "services",
      purchaseId: purchase.id,
      productId: unlinked!.id,
      deletedAt: at("12:05:00"),
    });
    const q = repositoryQueries(ctx.db);
    await q
      .insert(qualitySnapshot)
      .values(
        [retry!, gapOnly!].map((product) => ({
          entityId: product.id,
          kind: "product",
          rulesVersion: storedEntryFor("product").rulesVersion,
          checks: { product_external_id: "gap" as const },
        })),
      )
      .onConflictDoUpdate({
        target: qualitySnapshot.entityId,
        set: { checks: { product_external_id: "gap" } },
      });
    await q.insert(productCatalogLookup).values([
      {
        productId: retry!.id,
        evidence: "synthetic-private-lookup-evidence",
        attempts: 1,
        requestedAt: at("12:02:00"),
        attemptedAt: at("12:02:30"),
        nextAttemptAt: at("12:17:30"),
        outcome: {
          status: "failed",
          error: "synthetic-private-provider-error",
        },
      },
      {
        productId: waiting!.id,
        evidence: "synthetic-private-lookup-evidence",
        requestedAt: at("12:02:00"),
        nextAttemptAt: at("12:03:00"),
        outcome: { status: "awaiting_quality" },
      },
    ]);
    const addResearch = (
      owner: typeof party,
      time: string,
      kind: string,
      trigger: "scheduled" | "manual",
      purpose: "purchase_repair" | "product_enrichment" = "purchase_repair",
    ) =>
      insertRun({
        purpose,
        trigger,
        actorName: "Cubby",
        actorUserId: ctx.actor.userId,
        actorEmail: "sample@example.test",
        party: owner,
        createdAt: at(time),
        input: {
          kind,
          ...(purpose === "purchase_repair" ? { targetKind: "product" } : {}),
          productId: gapOnly!.id,
          privateText: "synthetic-private-research",
        },
      });
    await addResearch(
      party,
      "12:06:00",
      "included_product_research",
      "scheduled",
    );
    const capture = await addResearch(
      party,
      "12:06:10",
      CAPTURE_PRODUCT_KIND,
      "scheduled",
      "product_enrichment",
    );
    await addResearch(party, "12:06:20", "included_product_research", "manual");
    const otherResearch = await addResearch(
      other.party,
      "12:06:30",
      "included_product_research",
      "scheduled",
    );

    const trace = await readRecordTrace(ctx.db, purchase.shortcode, party.id);
    expect(
      trace.purchaseEvidence?.intake.map(({ kind, at, record }) => [
        kind,
        at,
        record.shortcode,
      ]),
    ).toEqual([
      ["email_received", "2026-05-04T12:00:10.000Z", orderEmail.shortcode],
      ["email_captured", "2026-05-04T12:00:20.000Z", orderEmail.shortcode],
      ["run_created", "2026-05-04T12:00:30.000Z", run.shortcode],
      ["purchase_booked", "2026-05-04T12:00:40.000Z", purchase.shortcode],
    ]);
    expect(trace.purchaseEvidence?.catalog).toMatchObject([
      {
        product: { shortcode: retry!.shortcode, label: "Synthetic Retry" },
        state: "retry_due",
        missingIdentifier: true,
        reason: "Lookup failed",
        attemptedAt: "2026-05-04T12:02:30.000Z",
        dueAt: "2026-05-04T12:17:30.000Z",
      },
      {
        product: { shortcode: waiting!.shortcode },
        state: "awaiting_quality",
        attemptedAt: null,
        dueAt: null,
      },
      {
        product: { shortcode: gapOnly!.shortcode },
        state: "no_lookup",
        missingIdentifier: true,
        requestedAt: null,
        attemptedAt: null,
        dueAt: null,
        research: {
          route: "capture",
          status: "Run ended",
          run: { shortcode: capture.shortcode },
        },
      },
    ]);
    expect(JSON.stringify(trace.purchaseEvidence)).not.toContain(
      "synthetic-private-",
    );
    const otherTrace = await readRecordTrace(
      ctx.db,
      purchase.shortcode,
      other.party.id,
    );
    expect(otherTrace.purchaseEvidence?.intake.map(({ kind }) => kind)).toEqual(
      ["purchase_booked"],
    );
    expect(otherTrace.purchaseEvidence?.catalog.at(-1)?.research).toMatchObject(
      {
        route: "public_research",
        status: "Completed",
        run: { shortcode: otherResearch.shortcode },
      },
    );
    expect(
      (await readRecordTrace(ctx.db, retry!.shortcode, party.id))
        .purchaseEvidence,
    ).toBeUndefined();
  });

  it("builds mail import -> scheduled repair with admission email -> settlement -> member edit, plus Operator Origin and referencesOnly", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const projectA = await insertFieldsFixture(ctx.db, "project", {
      name: "Kitchen Phase 1",
    });
    const projectB = await insertFieldsFixture(ctx.db, "project", {
      name: "Kitchen Phase 2",
    });
    const mailRun = await insertRun({
      purpose: "mail_import",
      trigger: "scheduled",
      actorName: "Pi",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
    });
    const orderEmail = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      runId: mailRun.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox-1",
      messageId: "msg-chain-1",
      checksum: "chk-mail-chain-1",
      status: "completed",
      subject: "Your synthetic order",
      sender: "orders@store.example.test",
      receivedAt: new Date("2026-05-01T10:00:00.000Z"),
    });
    const repairRun = await insertRun({
      purpose: "purchase_repair",
      trigger: "scheduled",
      cause: "scheduled",
      actorName: "Pi",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
      input: { admission: { confirmationEmailId: orderEmail.id } },
    });
    const piCmd = await insertCommand({
      runId: repairRun.id,
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      piTaskId: "pi-task-1",
    });

    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-01",
      orderId: "ORD-100",
      statedTotal: 4250n,
      defaultProjectId: projectB.id,
      notes: "Updated note",
    });

    await insertObservation({
      purchaseId: purchase.id,
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      runId: mailRun.id,
      emailId: orderEmail.id,
      externalKey: "mail-chain-1",
      createdAt: new Date("2026-05-01T10:00:05.000Z"),
    });
    const repairObs = await insertObservation({
      purchaseId: purchase.id,
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      runId: repairRun.id,
      route: "pi_browser_read",
      externalKey: "pi-chain-1",
      createdAt: new Date("2026-05-01T11:00:00.000Z"),
    });

    await repositoryQueries(ctx.db)
      .insert(auditLog)
      .values([
        {
          entityKind: "purchase",
          entityId: purchase.id,
          action: "create",
          userId: ctx.actor.userId,
          channel: "system",
          runId: mailRun.id,
          createdAt: new Date("2026-05-01T10:01:00.000Z"),
        },
        {
          entityKind: "purchase",
          entityId: purchase.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "system",
          runId: repairRun.id,
          changes: { itemized: { from: null, to: "item_chain_1" } },
          createdAt: new Date("2026-05-01T11:00:05.000Z"),
        },
        {
          entityKind: "purchase",
          entityId: purchase.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "web",
          clientName: "Cubby Web",
          changes: {
            defaultProjectId: { from: projectA.id, to: projectB.id },
            notes: { from: "Initial note", to: "Updated note" },
          },
          createdAt: new Date("2026-05-01T13:00:00.000Z"),
        },
      ]);

    await repositoryQueries(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `purchaseItemization:${purchase.id}`,
        slot: "itemization",
        field: "itemization",
        kind: "set",
        value: jsonSnapshot.parse(
          makeItemizationReceipt({
            receiptRef: "item_chain_1",
            runId: repairRun.id,
            observationId: repairObs.id,
            commandId: piCmd.id,
            claimModel: "synthetic-pi",
            vendorId: vendor.id,
          }),
        ),
        actorKind: "system",
        at: new Date("2026-05-01T11:00:05.000Z"),
      });

    const importReceipt = await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "Monarch Sync",
          fingerprint: "fp-chain-1",
          dateKind: "transaction",
          rowCountDeclared: 1,
          notes: null,
        },
        rows: [
          {
            rowPosition: 1,
            accountDescriptor: "Card",
            statementDate: "2026-05-01",
            providerAmount: -42.5,
            merchant: "Synthetic Vendor",
            rawDescription: "SYNTHETIC",
            sourceCategory: null,
            providerStatus: "posted",
            providerNotes: null,
          },
        ],
      }),
      ctx.actor,
    );
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Checking",
      identity: { kind: "bank_account", accountType: "checking" },
    });
    const tx = await insertFieldsFixture(ctx.db, "financialTransaction", {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-05-01",
      amount: 4250n,
      rawDescription: "SYNTHETIC",
    });
    const [stmtRow] = await repositoryQueries(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .limit(1);
    await repositoryQueries(ctx.db)
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: tx.id })
      .where(eq(sourceTransactionRecord.id, stmtRow!.id));
    await repositoryQueries(ctx.db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: tx.id,
        purchaseId: purchase.id,
        amountMinor: 4250n,
        createdAt: new Date("2026-05-01T12:00:00.000Z"),
        updatedAt: new Date("2026-05-01T12:00:00.000Z"),
      });

    const trace = await readRecordTrace(ctx.db, purchase.shortcode, party.id);
    expect(importReceipt.batchId).toBeTruthy();
    expect(
      trace.hops.map((hop) => ({
        kind: hop.kind,
        label: hop.label,
        actor: hop.actor,
        route: hop.route,
        reason: hop.reason,
        link: hop.link,
        recordEntity: hop.record?.entity,
        clientName: hop.clientName,
      })),
    ).toEqual([
      {
        kind: "evidence",
        label: "Order email",
        actor: null,
        route: null,
        reason: null,
        link: "none",
        recordEntity: "email",
        clientName: null,
      },
      {
        kind: "creation",
        label: "Created",
        actor: "Pi",
        route: null,
        reason: null,
        link: "recorded",
        recordEntity: undefined,
        clientName: null,
      },
      {
        kind: "update",
        label: "Added items",
        actor: "Pi",
        route: "pi_browser_read",
        reason: "Scheduled repair",
        link: "inferred",
        recordEntity: "email",
        clientName: null,
      },
      {
        kind: "settlement",
        label: "Bank charge matched",
        actor: null,
        route: null,
        reason: "Monarch",
        link: "inferred",
        recordEntity: "financialTransaction",
        clientName: null,
      },
      {
        kind: "update",
        label: "Updated",
        actor: expect.any(String),
        route: null,
        reason: null,
        link: "inferred",
        recordEntity: undefined,
        clientName: "Cubby Web",
      },
    ]);
    expect(trace.hops[2]?.record?.shortcode).toBe(orderEmail.shortcode);

    const byField = new Map(
      trace.fieldHops.map((entry) => [entry.field, entry]),
    );
    expect(byField.get("defaultProjectId")).toEqual({
      field: "defaultProjectId",
      hop: "h5",
      link: "recorded",
      replaced: [{ hop: null, text: "Kitchen Phase 1" }],
    });
    expect(byField.get("notes")).toEqual({
      field: "notes",
      hop: "h5",
      link: "recorded",
      replaced: [{ hop: null, text: "Initial note" }],
    });
    expect(byField.get("orderId")).toEqual({
      field: "orderId",
      hop: "h2",
      link: "inferred",
      replaced: [],
    });

    // referencesOnly skips the hop reader completely.
    const compact = await readRecordTrace(
      ctx.db,
      purchase.shortcode,
      party.id,
      true,
    );
    expect(compact.hops).toEqual([]);
    expect(compact.fieldHops).toEqual([]);
    expect(compact.purchaseEvidence).toBeUndefined();

    // Operator Inspector includes Origin block and respects viewer privacy.
    const ownerReport = await buildOperatorBaseline(
      ctx.db,
      "purchase",
      purchase.shortcode,
      Date.now(),
      party.id,
    );
    const originBlock = ownerReport.blocks.find(
      (block) => block.kind === "records" && block.key === "operator:origin",
    );
    expect(originBlock).toMatchObject({
      kind: "records",
      rows: expect.arrayContaining([
        expect.objectContaining({ id: orderEmail.shortcode }),
      ]),
    });
    expect(originBlock?.kind === "records" ? originBlock.rows.length : -1).toBe(
      5,
    );

    const anonReport = await buildOperatorBaseline(
      ctx.db,
      "purchase",
      purchase.shortcode,
      Date.now(),
      null,
    );
    const anonOrigin = anonReport.blocks.find(
      (block) => block.kind === "records" && block.key === "operator:origin",
    );
    // With no viewer, steps from a private email or a member's Run are left out.
    const anonIds =
      anonOrigin?.kind === "records" ? anonOrigin.rows.map((r) => r.id) : [];
    expect(anonIds.length).toBeGreaterThan(0);
    expect(anonIds.length).toBeLessThan(5);
    expect(anonIds).not.toContain(orderEmail.shortcode);
  });

  it("distinguishes Pi, already-open seed, member agent, mail-only itemization, billing fill without Pi, and undo", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const repairRun = await insertRun({
      purpose: "purchase_repair",
      trigger: "manual",
      cause: "member_request",
      actorName: "Member",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
    });
    const seedCmd = await insertCommand({
      runId: repairRun.id,
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      piTaskId: "seed",
    });
    const agentCmd = await insertCommand({
      runId: repairRun.id,
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      piTaskId: "member:cmd-1",
    });
    const mail = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: party.id,
      runId: repairRun.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox-1",
      messageId: "msg-mail-only-1",
      checksum: "chk-mail-only-1",
      status: "completed",
      subject: "Receipt mail",
      sender: "orders@store.example.test",
      receivedAt: new Date("2026-05-02T08:00:00.000Z"),
    });

    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-02",
    });
    const obsSeed = await insertObservation({
      purchaseId: purchase.id,
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      runId: repairRun.id,
      route: "browser_capture",
      externalKey: "seed-1",
      createdAt: new Date("2026-05-02T09:00:00.000Z"),
    });
    const obsMail = await insertObservation({
      purchaseId: purchase.id,
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      runId: repairRun.id,
      emailId: mail.id,
      externalKey: "mail-1",
      createdAt: new Date("2026-05-02T09:30:00.000Z"),
    });

    await repositoryQueries(ctx.db)
      .insert(decision)
      .values([
        {
          channel: "assignment",
          subject: `purchaseItemization:${purchase.id}`,
          slot: "itemization",
          field: "itemization",
          kind: "set",
          value: jsonSnapshot.parse(
            makeItemizationReceipt({
              receiptRef: "item_seed_1",
              runId: repairRun.id,
              observationId: obsSeed.id,
              commandId: seedCmd.id,
              claimModel: "synthetic-pi",
              vendorId: vendor.id,
            }),
          ),
          actorKind: "member",
          actorId: ctx.actor.userId,
          at: new Date("2026-05-02T09:05:00.000Z"),
        },
        {
          channel: "assignment",
          subject: `purchaseItemization:${purchase.id}`,
          slot: "itemization",
          field: "itemization",
          kind: "none",
          value: { receiptRef: "item_seed_1", holdDigest: null },
          actorKind: "member",
          actorId: ctx.actor.userId,
          at: new Date("2026-05-02T09:10:00.000Z"),
        },
        {
          channel: "assignment",
          subject: `purchaseItemization:${purchase.id}`,
          slot: "itemization",
          field: "itemization",
          kind: "set",
          value: jsonSnapshot.parse(
            makeItemizationReceipt({
              receiptRef: "item_mail_1",
              runId: repairRun.id,
              observationId: obsMail.id,
              commandId: null,
              claimModel: null,
              mailEmailId: mail.id,
              vendorId: vendor.id,
            }),
          ),
          actorKind: "member",
          actorId: ctx.actor.userId,
          at: new Date("2026-05-02T09:35:00.000Z"),
        },
      ]);
    await repositoryQueries(ctx.db)
      .insert(auditLog)
      .values({
        entityKind: "purchase",
        entityId: purchase.id,
        action: "update",
        userId: ctx.actor.userId,
        channel: "web",
        clientName: "Should Not Copy",
        changes: { itemizationUndone: { from: "item_seed_1", to: null } },
        createdAt: new Date("2026-05-02T09:10:00.000Z"),
      });

    // Billing fill with coordinatorModel + seed command must never say Pi.
    const billingReceipt = await recordRepairWrite(ctx.db, ctx.actor, {
      kind: "fill_from_billing",
      runId: repairRun.id,
      requestKey: "billing-1",
      requestDigest: "bd-1",
      generation: "gen-1",
      pageRef: "page-billing",
      commandId: seedCmd.id,
      model: "synthetic-pi",
      purchaseId: purchase.id,
      undo: {
        kind: "update_purchase_metadata",
        reversible: true,
        purchaseShortcode: purchase.shortcode,
      },
    });
    // Agent page save_order_page on the same Run + undo.
    const agentReceipt = await recordRepairWrite(ctx.db, ctx.actor, {
      kind: "save_order_page",
      runId: repairRun.id,
      requestKey: "agent-order-1",
      requestDigest: "ad-1",
      generation: "gen-1",
      pageRef: "page-agent",
      commandId: agentCmd.id,
      model: "synthetic-pi",
      purchaseId: purchase.id,
      undo: {
        kind: "update_purchase_metadata",
        reversible: true,
        purchaseShortcode: purchase.shortcode,
        before: { orderId: null },
        after: { orderId: "ORD-AGENT" },
      },
    });
    // Undo the agent repair write in Decision history.
    await repositoryQueries(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `repairWrite:${repairRun.id}`,
        slot: `agent-order-1:${purchase.id}`,
        field: "repairWrite",
        kind: "none",
        value: jsonSnapshot.parse(agentReceipt),
        actorKind: "member",
        actorId: ctx.actor.userId,
        at: new Date("2027-01-01T00:00:00.000Z"),
      });

    const { hops } = await readRecordHops(
      ctx.db,
      { entity: "purchase", id: purchase.id, shortcode: purchase.shortcode },
      party.id,
    );

    const seedHop = hops.find(
      (h) => h.label === "Added items" && h.route === "browser_capture",
    );
    expect(seedHop).toMatchObject({ reason: "Requested by member" });
    expect(seedHop?.actor).not.toBe("Pi");

    const undoHop = hops.find((h) => h.label === "Itemization undone");
    expect(undoHop).toMatchObject({
      kind: "undo",
      clientName: null,
      link: "recorded",
    });

    const mailHop = hops.find(
      (h) => h.label === "Added items" && h.route === null,
    );
    expect(mailHop?.record?.shortcode).toBe(mail.shortcode);
    expect(mailHop?.actor).not.toBe("Pi");

    const billingHop = hops.find((h) => h.label === "Billing history fill");
    expect(billingHop).toBeDefined();
    expect(billingHop?.actor).not.toBe("Pi");
    expect(billingHop?.route).not.toBe("pi_browser_read");
    expect(JSON.stringify(billingHop)).not.toContain('"Pi"');

    const agentHop = hops.find((h) => h.label === "Saved order page");
    expect(agentHop).toMatchObject({
      route: "agent_page",
      fields: ["orderId"],
    });
    expect(agentHop?.actor).not.toBe("Pi");
    expect(billingReceipt.receiptRef).toBeTruthy();
  });

  it("keeps two receipts in one Run and an unrelated audit write in that Run separate", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const sharedRun = await insertRun({
      purpose: "purchase_repair",
      trigger: "scheduled",
      actorName: "Member",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
    });
    const cmd = await insertCommand({
      runId: sharedRun.id,
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      piTaskId: "pi-task-multi",
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-03",
      orderId: "ORD-TWO",
      notes: "Audit note in same run",
    });

    await recordRepairWrite(ctx.db, ctx.actor, {
      kind: "save_order_page",
      runId: sharedRun.id,
      requestKey: "r1",
      requestDigest: "d1",
      generation: "gen-1",
      pageRef: "p1",
      commandId: cmd.id,
      model: "synthetic-pi",
      purchaseId: purchase.id,
      undo: {
        kind: "update_purchase_metadata",
        reversible: true,
        purchaseShortcode: purchase.shortcode,
        before: { orderId: null },
        after: { orderId: "ORD-TWO" },
      },
    });
    // Pi asked for this fill before a second reading was kept, so Cubby had
    // found the row.
    const pi = { ...ctx.actor, agentId: "pi:synthetic" };
    await recordRepairWrite(ctx.db, pi, {
      kind: "fill_from_billing",
      runId: sharedRun.id,
      requestKey: "r2",
      requestDigest: "d2",
      generation: "gen-1",
      pageRef: "p2",
      commandId: cmd.id,
      model: null,
      purchaseId: purchase.id,
      undo: {
        kind: "update_purchase_metadata",
        reversible: true,
        purchaseShortcode: purchase.shortcode,
      },
    });
    await repositoryQueries(ctx.db)
      .insert(auditLog)
      .values({
        entityKind: "purchase",
        entityId: purchase.id,
        action: "update",
        userId: ctx.actor.userId,
        channel: "system",
        runId: sharedRun.id,
        changes: { notes: { from: null, to: "Audit note in same run" } },
        // The receipt writer uses the PostgreSQL clock. Keep the audit after both receipts.
        createdAt: sql`(SELECT max(${decision.at}) FROM ${decision}
          WHERE ${decision.subject} = ${`repairWrite:${sharedRun.id}`}) + interval '1 millisecond'`,
      });

    const { hops, fieldHops } = await readRecordHops(
      ctx.db,
      { entity: "purchase", id: purchase.id, shortcode: purchase.shortcode },
      party.id,
    );
    const orderPageHop = hops.find((h) => h.label === "Saved order page");
    const billingHop = hops.find((h) => h.label === "Billing history fill");
    const auditHop = hops.find(
      (h) => h.kind === "update" && h.fields.includes("notes"),
    );
    expect(orderPageHop?.fields).toEqual(["orderId"]);
    expect(billingHop).toMatchObject({
      fields: [],
      route: null,
      actor: "Member",
    });
    expect(auditHop).toBeDefined();
    expect(auditHop?.key).not.toBe(orderPageHop?.key);
    expect(auditHop?.link).toBe("recorded");
    expect(fieldHops.find((f) => f.field === "orderId")?.hop).toBe(
      orderPageHop?.key,
    );
    expect(fieldHops.find((f) => f.field === "notes")?.hop).toBe(auditHop?.key);
  });

  it("redacts another member's private email and Run, including replaced text and hidden-write field blocking", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const other = await insertOtherMember();
    const otherRun = await insertRun({
      purpose: "mail_import",
      trigger: "scheduled",
      actorName: "Other Member",
      actorUserId: other.userId,
      actorEmail: "other@example.test",
      party: other.party,
    });
    const otherEmail = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: other.party.id,
      runId: otherRun.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox-other",
      messageId: "msg-private-other",
      checksum: "chk-mail-private-other",
      status: "completed",
      subject: "Secret subject",
      sender: "secret@store.example.test",
      receivedAt: new Date("2026-05-04T09:00:00.000Z"),
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-04",
      notes: "Shared note",
      displayLabel: "Private-touched label",
    });
    await insertObservation({
      purchaseId: purchase.id,
      vendorId: vendor.id,
      ledgerPartyId: other.party.id,
      runId: otherRun.id,
      emailId: otherEmail.id,
      externalKey: "other-mail-obs",
      createdAt: new Date("2026-05-04T09:00:00.000Z"),
    });
    await repositoryQueries(ctx.db)
      .insert(auditLog)
      .values([
        {
          entityKind: "purchase",
          entityId: purchase.id,
          action: "create",
          userId: ctx.actor.userId,
          channel: "web",
          createdAt: new Date("2026-05-04T09:05:00.000Z"),
        },
        {
          entityKind: "purchase",
          entityId: purchase.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "web",
          changes: { notes: { from: null, to: "Shared note" } },
          createdAt: new Date("2026-05-04T09:10:00.000Z"),
        },
        {
          entityKind: "purchase",
          entityId: purchase.id,
          action: "update",
          userId: other.userId,
          channel: "system",
          runId: otherRun.id,
          clientName: "Private Client",
          changes: {
            notes: { from: "Secret prior", to: "Shared note" },
            displayLabel: { from: "Old private", to: "Private-touched label" },
          },
          createdAt: new Date("2026-05-04T09:20:00.000Z"),
        },
      ]);

    const { hops, fieldHops } = await readRecordHops(
      ctx.db,
      { entity: "purchase", id: purchase.id, shortcode: purchase.shortcode },
      party.id,
    );
    expect(hops.map((hop) => hop.kind)).toEqual(["creation", "update"]);
    // Hidden write to `notes` blocks older visible write; hidden write to `displayLabel` prevents creation inference.
    expect(fieldHops.find((f) => f.field === "notes")).toBeUndefined();
    expect(fieldHops.find((f) => f.field === "displayLabel")).toBeUndefined();
    expect(JSON.stringify({ hops, fieldHops })).not.toContain("Secret");
    expect(JSON.stringify({ hops, fieldHops })).not.toContain("Private Client");
  });

  it("traces a private record for its owner alone", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const other = await insertOtherMember();
    await repositoryQueries(ctx.db).insert(auditLog).values({
      entityKind: "vendorAccount",
      entityId: account.id,
      action: "create",
      userId: ctx.actor.userId,
      channel: "web",
    });
    const hopsFor = async (member: typeof party.id | null) =>
      (
        await readRecordHops(
          ctx.db,
          {
            entity: "vendorAccount",
            id: account.id,
            shortcode: account.shortcode,
          },
          member,
        )
      ).hops.length;
    expect(await hopsFor(party.id)).toBe(1);
    expect(await hopsFor(other.party.id)).toBe(0);
    expect(await hopsFor(null)).toBe(0);
  });

  it("excludes member_session Runs from automaticChanges, activity digest, and Pi/Cubby attribution, and emits no hop from a bare Run", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const sessionRun = await insertRun({
      purpose: "member_session",
      trigger: "manual",
      actorName: "Member",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
    });
    // A bare purchase_repair Run with no receipt or audit row must produce no hop.
    await insertRun({
      purpose: "purchase_repair",
      trigger: "scheduled",
      actorName: "Pi",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-05",
      notes: "Session edit",
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Session Product",
    });
    await repositoryQueries(ctx.db)
      .insert(auditLog)
      .values([
        {
          entityKind: "purchase",
          entityId: purchase.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "web",
          runId: sessionRun.id,
          changes: { notes: { from: null, to: "Session edit" } },
          createdAt: new Date("2026-05-05T10:00:00.000Z"),
        },
        {
          entityKind: "product",
          entityId: product.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "web",
          runId: sessionRun.id,
          changes: { name: { from: "Old", to: "Session Product" } },
          createdAt: new Date("2026-05-05T10:05:00.000Z"),
        },
      ]);

    const { hops } = await readRecordHops(
      ctx.db,
      { entity: "purchase", id: purchase.id, shortcode: purchase.shortcode },
      party.id,
    );
    expect(hops.filter((h) => h.kind === "update")).toHaveLength(1);
    const sessionHop = hops.find((h) => h.kind === "update")!;
    expect(sessionHop.actor).not.toBe("Pi");
    expect(sessionHop.actor).not.toBe("Cubby");
    expect(hops.every((h) => h.run === undefined)).toBe(true);

    const baseline = await buildOperatorBaseline(
      ctx.db,
      "purchase",
      purchase.shortcode,
      Date.now(),
      party.id,
    );
    const stats = baseline.blocks.find((b) => b.kind === "stats");
    const automaticFigure =
      stats?.kind === "stats"
        ? stats.figures.find((f) => f.label === "By Cubby")
        : undefined;
    expect(automaticFigure?.value).toBe(0);

    const digest = await readActivitySince(
      ctx.db,
      ctx.actor.userId,
      "2026-05-05T00:00:00.000Z",
    );
    expect(
      digest.items.find((item) => item.key === "products")?.count ?? 0,
    ).toBe(0);
  });

  it("matches money and timestamp fields in a non-UTC timezone, omits mismatches and truncated inferences, and keeps creation past the cap", async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const purchase = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-05-06",
        statedTotal: 1995n,
        notes: "Current note",
      });
      await repositoryQueries(ctx.db)
        .insert(auditLog)
        .values([
          {
            entityKind: "purchase",
            entityId: purchase.id,
            action: "create",
            userId: ctx.actor.userId,
            channel: "web",
            createdAt: new Date("2026-05-06T08:00:00.000Z"),
          },
          {
            entityKind: "purchase",
            entityId: purchase.id,
            action: "update",
            userId: ctx.actor.userId,
            channel: "web",
            changes: {
              statedTotal: { from: 15, to: 19.95 },
              notes: { from: "Old", to: "Different than current" },
            },
            createdAt: new Date("2026-05-06T09:00:00.000Z"),
          },
        ]);
      const pTrace = await readRecordHops(
        ctx.db,
        { entity: "purchase", id: purchase.id, shortcode: purchase.shortcode },
        party.id,
      );
      expect(pTrace.fieldHops.find((f) => f.field === "statedTotal")).toEqual({
        field: "statedTotal",
        hop: "h2",
        link: "recorded",
        replaced: [{ hop: null, text: "15" }],
      });
      // Mismatched `to` omits `notes`.
      expect(pTrace.fieldHops.find((f) => f.field === "notes")).toBeUndefined();

      const product = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic Tool",
      });
      const boughtInstant = "2026-05-06T17:45:12.345Z";
      const wish = await insertWithShortcode(ctx.db, "wishlistItem", {
        productId: product.id,
        ledgerPartyId: party.id,
        boughtAt: new Date(boughtInstant),
      });
      await repositoryQueries(ctx.db)
        .insert(auditLog)
        .values({
          entityKind: "wishlistItem",
          entityId: wish.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "web",
          changes: { boughtAt: { from: null, to: boughtInstant } },
          createdAt: new Date("2026-05-06T17:46:00.000Z"),
        });
      const wEqual = await readRecordHops(
        ctx.db,
        { entity: "wishlistItem", id: wish.id, shortcode: wish.shortcode },
        party.id,
      );
      expect(wEqual.fieldHops.find((f) => f.field === "boughtAt")).toEqual({
        field: "boughtAt",
        hop: "h1",
        link: "recorded",
        replaced: [],
      });

      // Different instant on the same day must be omitted.
      await repositoryQueries(ctx.db)
        .insert(auditLog)
        .values({
          entityKind: "wishlistItem",
          entityId: wish.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "web",
          changes: {
            boughtAt: { from: boughtInstant, to: "2026-05-06T19:00:00.000Z" },
          },
          createdAt: new Date("2026-05-06T19:01:00.000Z"),
        });
      const wDiff = await readRecordHops(
        ctx.db,
        { entity: "wishlistItem", id: wish.id, shortcode: wish.shortcode },
        party.id,
      );
      expect(
        wDiff.fieldHops.find((f) => f.field === "boughtAt"),
      ).toBeUndefined();

      // Truncated audit history (>60 updates) keeps creation hop past 40-hop cap and omits inferred creation fields.
      const noisy = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-05-07",
        orderId: "KEEP-ORDER",
      });
      await repositoryQueries(ctx.db)
        .insert(auditLog)
        .values([
          {
            entityKind: "purchase",
            entityId: noisy.id,
            action: "create",
            userId: ctx.actor.userId,
            channel: "web",
            createdAt: new Date("2026-05-07T00:00:00.000Z"),
          },
          ...Array.from({ length: 65 }, (_, index) => ({
            entityKind: "purchase" as const,
            entityId: noisy.id,
            action: "update" as const,
            userId: ctx.actor.userId,
            channel: "web" as const,
            changes: { notes: { from: `v${index}`, to: `v${index + 1}` } },
            createdAt: new Date(Date.UTC(2026, 4, 7, 1, index)),
          })),
        ]);
      const capped = await readRecordHops(
        ctx.db,
        { entity: "purchase", id: noisy.id, shortcode: noisy.shortcode },
        party.id,
      );
      expect(capped.hops).toHaveLength(40);
      expect(capped.hops[0]?.kind).toBe("creation");
      expect(
        capped.fieldHops.find((f) => f.field === "orderId"),
      ).toBeUndefined();
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it("shows absorbed Purchase receipts on a merged Purchase, keeps statement count constant, and uses indexes for readRepairWriteHistory", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const repairRun = await insertRun({
      purpose: "purchase_repair",
      trigger: "scheduled",
      actorName: "Pi",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      party,
    });
    const cmd = await insertCommand({
      runId: repairRun.id,
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      piTaskId: "pi-merged-1",
    });
    const survivor = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-08",
    });
    const absorbed = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-08",
    });
    await recordRepairWrite(ctx.db, ctx.actor, {
      kind: "save_order_page",
      runId: repairRun.id,
      requestKey: "merged-key-1",
      requestDigest: "md-1",
      generation: "gen-1",
      pageRef: "page-merged",
      commandId: cmd.id,
      model: "synthetic-pi",
      purchaseId: absorbed.id,
      undo: {
        kind: "update_purchase_metadata",
        reversible: true,
        purchaseShortcode: absorbed.shortcode,
        before: { orderId: null },
        after: { orderId: "ORD-ABSORBED" },
      },
    });
    await repositoryQueries(ctx.db)
      .update(entityIdentity)
      .set({ mergedIntoId: survivor.id, deletedAt: new Date() })
      .where(eq(entityIdentity.id, absorbed.id));

    const merged = await readRecordHops(
      ctx.db,
      { entity: "purchase", id: survivor.id, shortcode: survivor.shortcode },
      party.id,
    );
    expect(merged.hops.some((h) => h.label === "Saved order page")).toBe(true);

    // Statement count stays constant as audit hop count grows.
    const countStatements = async (target: {
      id: string;
      shortcode: string;
    }) => {
      const rawDb = unwrapDb(ctx.db);
      const original = rawDb.execute.bind(rawDb);
      let count = 0;
      rawDb.execute = ((...args: Parameters<typeof rawDb.execute>) => {
        count += 1;
        return original(...args);
      }) as typeof rawDb.execute;
      try {
        await readRecordHops(
          ctx.db,
          { entity: "purchase", id: target.id, shortcode: target.shortcode },
          party.id,
        );
      } finally {
        rawDb.execute = original;
      }
      return count;
    };

    const beforeCount = await countStatements(survivor);
    await repositoryQueries(ctx.db)
      .insert(auditLog)
      .values(
        Array.from({ length: 20 }, (_, i) => ({
          entityKind: "purchase" as const,
          entityId: survivor.id,
          action: "update" as const,
          userId: ctx.actor.userId,
          channel: "web" as const,
          changes: { notes: { from: `a${i}`, to: `a${i + 1}` } },
          createdAt: new Date(Date.UTC(2026, 4, 8, 12, i)),
        })),
      );
    const afterCount = await countStatements(survivor);
    expect(afterCount).toBe(beforeCount);
    expect(beforeCount).toBeLessThanOrEqual(8);

    // EXPLAIN check on readRepairWriteHistory query.
    const planRows = await unwrapDb(ctx.db).execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN WITH current_writes AS (
        SELECT "DecisionCurrentState".subject, "DecisionCurrentState".channel,
          "DecisionCurrentState".slot, "DecisionCurrentState".kind,
          "DecisionCurrentState".value, "DecisionCurrentState".at,
          "DecisionCurrentState"."actorId"
        FROM "DecisionCurrentState"
        WHERE "DecisionCurrentState"."subjectType" = ${"repairWrite"}
          AND "DecisionCurrentState".channel = ${"assignment"}
          AND "DecisionCurrentState".field = ${"repairWrite"}
          AND ("DecisionCurrentState".value->>'purchaseId') IN (
            SELECT own.id::text FROM "Entity" own
            WHERE own.id = ${survivor.id}::uuid OR own."mergedIntoId" = ${survivor.id}::uuid
          )
      )
      SELECT c.kind, c.value, c.at,
        coalesce(written.at, c.at) AS "writtenAt",
        coalesce(written."actorId", c."actorId") AS "writtenBy"
      FROM current_writes c
      LEFT JOIN LATERAL (
        SELECT h.at, h."actorId" FROM "Decision" h
        WHERE h.subject = c.subject AND h.channel = c.channel AND h.slot = c.slot
          AND h.kind = ${"set"}
        ORDER BY h.at DESC, h.id DESC LIMIT 1
      ) written ON true
      ORDER BY coalesce(written.at, c.at) DESC, c.slot DESC`,
    );
    const planText = planRows.rows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(planText).toMatch(
      /Index Scan using "DecisionCurrentState_(channel_field_subject|type_channel_slot_key)_idx"/u,
    );
    expect(planText).toContain("field = 'repairWrite'");
    expect(planText).toContain("Decision_slot_idx");
    expect(planText).toContain("Entity_mergedIntoId_idx");
  });

  it("does not crash when a Run has a non-UUID admission.confirmationEmailId", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Trace Vendor",
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-05-02",
    });
    const malformedRun = await insertRun({
      purpose: "purchase_repair",
      trigger: "scheduled",
      cause: "scheduled",
      actorName: "Pi",
      actorUserId: ctx.actor.userId,
      actorEmail: "trace-member@example.invalid",
      party,
      input: {
        admission: {
          confirmationEmailId: "EML-2AAA",
        },
      },
    });
    const obs = await insertObservation({
      purchaseId: purchase.id,
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      runId: malformedRun.id,
      externalKey: "synthetic-non-uuid-admission-1",
      createdAt: new Date("2026-05-02T10:00:00.000Z"),
    });
    await repositoryQueries(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `purchaseItemization:${purchase.id}`,
        slot: "itemization",
        field: "itemization",
        kind: "set",
        value: jsonSnapshot.parse(
          makeItemizationReceipt({
            receiptRef: "item_non_uuid_admission",
            runId: malformedRun.id,
            observationId: obs.id,
            commandId: null,
            claimModel: "synthetic-model",
            vendorId: vendor.id,
          }),
        ),
        actorKind: "system",
        at: new Date("2026-05-02T10:00:05.000Z"),
      });

    const trace = await readRecordTrace(ctx.db, purchase.shortcode, party.id);
    expect(trace.hops.length).toBeGreaterThan(0);
  });
});
