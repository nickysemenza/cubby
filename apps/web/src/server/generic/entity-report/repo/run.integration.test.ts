import { runShortcode } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { startImportRunFixture } from "~/domains/purchase-import/server/service/import-run.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  importPreparedLine,
  importPreparedOrder,
  run as runTable,
  runOperation,
  runStep,
} from "~/server/db/schema";
import { seedRunFinding } from "~/server/testing/run-finding.fixtures";

import {
  buildEntityReport as buildReport,
  buildEntityReports as buildReports,
} from ".";

/** What a Run page polls: one batched read, not one request per slot. */
const POLLED = [
  "run.live-progress",
  "run.import-stats",
  "run.import-progress-live",
  "run.import-progress-stopped",
  "run.import-purchases",
  "run.open-work",
  "run.import-targets",
  "run.import-prepared-orders",
  "run.import-timeline",
] as const;

describe("Run detail reports", () => {
  const ctx = withTestDb();
  const buildEntityReport = (
    db: typeof ctx.db,
    input: Parameters<typeof buildReport>[1],
  ) => buildReport(db, input, async () => null, ctx.actor);
  const buildEntityReports = (
    db: typeof ctx.db,
    input: Parameters<typeof buildReports>[1],
  ) => buildReports(db, input, async () => null, ctx.actor);

  async function startRun() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Report test member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Report vendor ${crypto.randomUUID()}`,
      website: "https://shop.example.test",
      browserDomains: ["shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
    });
    return { run, id: runShortcode.parse(run.publicId), vendor, party };
  }

  it("separates a publication-only Sweep from later manual applications and revisited inputs", async () => {
    const { run, id, vendor } = await startRun();
    await getDb(ctx.db)
      .update(runTable)
      .set({ purpose: "sweep", status: "completed" })
      .where(eq(runTable.id, run.id));
    await getDb(ctx.db).insert(runStep).values({
      runId: run.id,
      key: "statement_label",
      label: "Label inputs",
      position: 0,
      state: "done",
      found: 2,
      done: 3,
    });
    const read = () =>
      buildEntityReport(ctx.db, {
        slot: "run.results",
        scope: { kind: "record", id },
      });
    const before = await read();
    const figures = (report: typeof before, title: string) =>
      report.blocks.flatMap((block) =>
        block.kind === "stats" && block.title === title ? block.figures : [],
      );
    expect(figures(before, "Changed by this Run")).toContainEqual({
      label: "Records",
      value: 0,
      format: "count",
      icon: "records",
    });
    expect(before.blocks).toContainEqual(
      expect.objectContaining({
        kind: "table",
        title: "Inputs processed",
        rows: [
          expect.objectContaining({ cells: ["Label inputs", "3", "0", "0"] }),
        ],
      }),
    );
    await getDb(ctx.db)
      .insert(auditLog)
      .values({
        entityKind: "vendor",
        entityId: vendor.id,
        action: "update",
        userId: ctx.actor.userId,
        channel: "web",
        changes: {
          name: { from: "Synthetic vendor", to: "Synthetic reviewed vendor" },
        },
      });
    const after = await read();
    expect(figures(after, "Changed by this Run")).toEqual(
      figures(before, "Changed by this Run"),
    );
    expect(
      after.blocks.flatMap((block) =>
        block.kind === "records" ? block.rows : [],
      ),
    ).toEqual([]);
  });

  it("lists actual Run-owned records once while retaining distinct create and edit counts", async () => {
    const { run, id, vendor } = await startRun();
    await getDb(ctx.db)
      .insert(auditLog)
      .values(
        ["create", "update", "update"].map((action) => ({
          runId: run.id,
          entityKind: "vendor" as const,
          entityId: vendor.id,
          action,
          userId: ctx.actor.userId,
          channel: "mcp" as const,
        })),
      );
    const report = await buildEntityReport(ctx.db, {
      slot: "run.results",
      scope: { kind: "record", id },
    });
    expect(report.blocks).toContainEqual({
      kind: "stats",
      title: "Changed by this Run",
      figures: [
        { label: "Records", value: 1, format: "count", icon: "records" },
        { label: "Created", value: 1, format: "count", icon: "created" },
        { label: "Edited", value: 1, format: "count", icon: "update" },
        { label: "Deleted", value: 0, format: "count", icon: "delete" },
      ],
    });
    const records = report.blocks.flatMap((block) =>
      block.kind === "records" ? block.rows : [],
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      entity: "vendor",
      id: vendor.shortcode,
      badges: [{ label: "Created" }, { label: "Edited" }],
    });
  });

  it("reports live progress for a running import and stops when paused", async () => {
    const { id, run } = await startRun();
    const report = () =>
      buildEntityReport(ctx.db, {
        slot: "run.import-stats",
        scope: { kind: "record", id },
      });
    const initial = await report();
    expect(initial).toMatchObject({ live: true, status: "running" });
    expect(initial.blocks[0]?.kind).toBe("stats");

    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "paused" })
      .where(eq(runTable.id, run.id));
    expect(await report()).toMatchObject({ live: false, status: "paused" });
  });

  it("lists the audit entries the run wrote with a link to each record", async () => {
    const { run, id, vendor } = await startRun();
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
      displayLabel: "Report purchase",
    });
    await getDb(ctx.db)
      .insert(auditLog)
      .values({
        runId: run.id,
        entityKind: "purchase",
        entityId: purchase.id,
        action: "update",
        changes: { displayLabel: { from: "Old", to: "Report purchase" } },
        userId: ctx.actor.userId,
        channel: "mcp",
      });
    const report = await buildEntityReport(ctx.db, {
      slot: "run.changes",
      scope: { kind: "record", id: id },
    });
    const block = report.blocks[0];
    if (block?.kind !== "records") throw new Error("expected records");
    expect(block.rows[0]?.title).toContain("Updated purchase");
    expect(block.rows[0]?.entity).toBe("purchase");
    expect(block.rows[0]?.lines?.map((line) => line.text)).toContain(
      "displayLabel: Old → Report purchase",
    );
  });

  // Photo Runs have no import reports; their durable timeline must not load
  // targets, prepared orders, or restart inputs on each report poll. Private
  // provider receipts stay hidden and the next request must see new work.
  it("polls photo Run reports with only their public operation evidence", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic photo report member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const run = await startPhotoInventoryRun(ctx.db, {
      actorUserId: ctx.actor.userId,
    });
    const id = runShortcode.parse(run.publicId);
    const finding = await seedRunFinding(ctx.db, {
      runId: run.id,
      ledgerPartyId: party.id,
      entityId: run.id,
      entityKind: "run",
      kind: "synthetic_note",
      summary: "Synthetic photo finding",
      evidenceFingerprint: "d".repeat(64),
    });
    const operationId = "synthetic-photo-work";
    await getDb(ctx.db)
      .insert(runOperation)
      .values([
        {
          runId: run.id,
          operationId,
          kind: "synthetic_photo_work",
          inputFingerprint: "a".repeat(64),
          startedAt: new Date("2026-09-20T00:00:00Z"),
          state: "completed",
          result: { privatePayload: "Synthetic result" },
        },
        {
          runId: run.id,
          operationId: "synthetic-private-receipt",
          kind: "research_mail_page",
          inputFingerprint: "b".repeat(64),
          state: "completed",
        },
      ]);
    const batch = await buildEntityReports(ctx.db, { id, slots: [...POLLED] });
    const timeline = batch.reports.find(
      (entry) => entry.slot === "run.import-timeline",
    )?.report;
    const rows = timeline?.blocks.flatMap((block) =>
      block.kind === "records" ? block.rows : [],
    );
    expect(rows?.map((row) => row.key)).toEqual([operationId]);
    expect(JSON.stringify(timeline)).not.toContain("Synthetic result");
    const findings = batch.reports.find(
      (entry) => entry.slot === "run.open-work",
    )?.report;
    const findingRows = findings?.blocks.flatMap((block) =>
      block.kind === "records" ? block.rows : [],
    );
    expect(findingRows?.[0]).toMatchObject({
      key: finding.id,
      lines: [expect.objectContaining({ text: "Synthetic photo finding" })],
      commands: [],
    });
    const importReports = batch.reports.filter(
      ({ slot }) =>
        slot !== "run.live-progress" &&
        slot !== "run.import-timeline" &&
        slot !== "run.open-work",
    );
    expect(importReports.flatMap(({ report }) => report.blocks)).toEqual([]);
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: run.id,
        operationId: "synthetic-new-work",
        kind: "synthetic_photo_work",
        inputFingerprint: "c".repeat(64),
        startedAt: new Date("2026-09-20T00:00:01Z"),
        state: "completed",
      });
    const next = await buildEntityReport(ctx.db, {
      scope: { kind: "record", id: id },
      slot: "run.import-timeline",
    });
    const nextRows = next.blocks.flatMap((block) =>
      block.kind === "records" ? block.rows : [],
    );
    expect(nextRows).toHaveLength(1);
    expect(nextRows[0]).toMatchObject({
      key: operationId,
      trailing: "×2",
      detail: { label: "2 events" },
    });
    expect(nextRows[0]?.detail?.text).toContain(operationId);
    expect(nextRows[0]?.detail?.text).toContain("synthetic-new-work");
  });

  it("keeps the polled import reports apart, so one broken payload fails only its own", async () => {
    const { run, id } = await startRun();
    await getDb(ctx.db)
      .update(runTable)
      .set({
        imported: 2,
        progressHistory: [
          {
            generation: "synthetic-generation",
            sequence: 0,
            eventId: "synthetic-event",
            phase: "reading",
            currentItem: null,
            awaitingApproval: false,
            detail: null,
            createdAt: "2026-09-20T00:00:00.000Z",
          },
        ],
      })
      .where(eq(runTable.id, run.id));
    const [order] = await getDb(ctx.db)
      .insert(importPreparedOrder)
      .values({
        runId: run.id,
        prepareOperationId: "synthetic-prepare",
        itemOperationId: "synthetic-prepare-item",
        stableOrderId: "synthetic-order",
        sourceKind: "vendor_export",
        sourceExternalKey: "synthetic-source",
        sourceChecksum: "a".repeat(64),
        evidenceChecksum: "b".repeat(64),
        extractionRevision: "synthetic",
        extraction: {},
        targetFingerprint: "c".repeat(64),
        evidenceFingerprint: "d".repeat(64),
      })
      .returning();
    if (!order) throw new Error("The prepared order was not stored.");
    const [line] = await getDb(ctx.db)
      .insert(importPreparedLine)
      .values({
        preparedOrderId: order.id,
        stableLineId: "synthetic-line",
        position: 0,
        line: { title: "Synthetic part", amount: 5, lineKind: "principal" },
        identifiers: {},
        candidates: [],
      })
      .returning();
    if (!line) throw new Error("The prepared line was not stored.");
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: run.id,
        operationId: "synthetic-commit",
        kind: "commit_purchase_import",
        inputFingerprint: "e".repeat(64),
        state: "completed",
        result: {
          runId: id,
          operationId: "synthetic-commit",
          status: "running",
          items: [
            {
              stableOrderId: "synthetic-order",
              outcome: "created",
              purchaseId: null,
              findingCount: 0,
            },
          ],
        },
      });
    // A live Run's reports show time passing, so both reads happen at one time.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    try {
      const read = async () => {
        const batch = await buildEntityReports(ctx.db, {
          id,
          slots: [...POLLED],
        });
        return {
          failed: (batch.failures ?? []).map((failure) => failure.slot),
          blocks: (slot: (typeof POLLED)[number]) =>
            batch.reports.find((entry) => entry.slot === slot)?.report.blocks,
        };
      };

      const whole = await read();
      expect(whole.failed).toEqual([]);
      expect(whole.blocks("run.import-prepared-orders")?.[0]).toMatchObject({
        form: {
          disabledReason: expect.stringMatching(/^Submission recorded/u),
        },
      });

      await getDb(ctx.db)
        .update(importPreparedLine)
        .set({ line: {} })
        .where(eq(importPreparedLine.id, line.id));
      const broken = await read();
      expect(broken.failed).toEqual(["run.import-prepared-orders"]);
      const others = POLLED.filter(
        (slot) => slot !== "run.import-prepared-orders",
      );
      expect(others.map(broken.blocks)).toEqual(others.map(whole.blocks));
      expect(broken.blocks("run.import-stats")?.[0]).toMatchObject({
        figures: expect.arrayContaining([
          expect.objectContaining({ label: "Imported", value: 2 }),
        ]),
      });
      expect(broken.blocks("run.import-progress-live")?.[0]).toMatchObject({
        kind: "note",
        text: "reading",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists only unfinished work as open", async () => {
    const { run, id } = await startRun();
    await getDb(ctx.db)
      .insert(runOperation)
      .values(
        (["started", "completed", "failed"] as const).map((state, index) => ({
          runId: run.id,
          operationId: `synthetic-${state}`,
          kind: "synthetic_work",
          inputFingerprint: String(index).repeat(64),
          startedAt: new Date(Date.UTC(2026, 8, 20, 0, 0, index)),
          state,
        })),
      );
    const { blocks } = await buildEntityReport(ctx.db, {
      slot: "run.open-work",
      scope: { kind: "record", id },
    });
    expect(
      blocks.flatMap((block) =>
        block.kind === "table" ? block.rows.map((row) => row.id) : [],
      ),
    ).toEqual(["operation:synthetic-started"]);
  });

  it("keeps paged Run cursors and reads updated status on the next request", async () => {
    const { run, id, vendor } = await startRun();
    await getDb(ctx.db)
      .insert(auditLog)
      .values(
        Array.from({ length: 26 }, (_, index) => ({
          runId: run.id,
          entityKind: "vendor" as const,
          entityId: vendor.id,
          action: "update",
          userId: ctx.actor.userId,
          channel: "mcp" as const,
          changes: { name: { from: "Before", to: `Page fixture ${index}` } },
          createdAt: new Date(Date.UTC(2026, 8, 20, 0, 0, index)),
        })),
      );
    const first = await buildEntityReport(ctx.db, {
      scope: { kind: "record", id: id },
      slot: "run.changes",
    });
    expect(first.nextCursor).toBeTruthy();
    const second = await buildEntityReport(ctx.db, {
      scope: { kind: "record", id: id },
      slot: "run.changes",
      cursor: first.nextCursor,
    });
    const rows = (report: typeof first) =>
      report.blocks.flatMap((block) =>
        block.kind === "records" ? block.rows : [],
      );
    expect(rows(first)).toHaveLength(25);
    expect(rows(second)).toHaveLength(1);
    expect(rows(first).map(({ key }) => key)).not.toContain(
      rows(second)[0]?.key,
    );
    expect(second.nextCursor).toBeUndefined();
    await getDb(ctx.db)
      .update(runTable)
      .set({ status: "completed" })
      .where(eq(runTable.id, run.id));
    const stopped = await buildEntityReports(ctx.db, {
      id,
      slots: ["run.changes", "run.import-stats"],
    });
    expect(
      stopped.reports.map(({ report }) => [report.status, report.live]),
    ).toEqual([
      ["completed", false],
      ["completed", false],
    ]);
  });

  it("serves the log and usage reports, and refuses an unknown run", async () => {
    const { id } = await startRun();
    const log = await buildEntityReport(ctx.db, {
      slot: "run.import-debug-log",
      scope: { kind: "record", id: id },
    });
    expect(log.blocks.length).toBeGreaterThan(0);
    const usage = await buildEntityReport(ctx.db, {
      slot: "run.ai-usage",
      scope: { kind: "record", id: id },
    });
    expect(usage.blocks.at(-1)).toMatchObject({
      kind: "records",
      empty: "No AI calls were recorded for this run.",
    });
    await expect(
      buildEntityReport(ctx.db, {
        slot: "run.ai-usage",
        scope: { kind: "record", id: "RUN-9Z9Z" },
      }),
    ).rejects.toThrow("was not found");
  });

  it("renders run.import-purchases as a table with purchase details and record links", async () => {
    const { run, id, vendor, party } = await startRun();
    const touchedPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYN-RUN-TABLE-1",
      date: "2026-10-12",
      statedTotal: 4250n,
      purchaserOverrideId: party.id,
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: touchedPurchase.id,
      name: "Synthetic touched line",
      cost: 4250n,
      date: "2026-10-12",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
    });
    await getDb(ctx.db).insert(auditLog).values({
      runId: run.id,
      entityKind: "purchase",
      entityId: touchedPurchase.id,
      action: "create",
      channel: "system",
      userId: ctx.actor.userId,
      changes: {},
    });

    const report = await buildEntityReport(ctx.db, {
      slot: "run.import-purchases",
      scope: { kind: "record", id },
    });
    const table = report.blocks.find((block) => block.kind === "table");
    expect(table).toMatchObject({
      kind: "table",
      columns: [
        "Purchase",
        "Vendor",
        "Date",
        "Purchaser",
        "Spend",
        "Settlement",
      ],
      rows: [
        expect.objectContaining({
          id: touchedPurchase.shortcode,
          ref: { entity: "purchase", id: touchedPurchase.shortcode },
          cells: expect.arrayContaining([vendor.name, party.name, "$42.50"]),
        }),
      ],
    });
  });
});
