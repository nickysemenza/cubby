import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { buildEntity } from "tooling/factories/build";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { parseEntityTimelineInput } from "~/entity/generated/entity-timelines.gen";
import { householdLocalDate } from "~/lib/household-date";
import { task } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { defaultTimeline } from "./default-timeline";

const createdTask = async (
  context: ReturnType<typeof entityKernelContextSchema.parse>,
  data: { name: string; due?: { start: string | null; end: string | null } },
) => {
  const result = await executeEntity(context, {
    action: "create",
    entity: "task",
    data: buildEntity("task", { trade: "other", ...data }),
  });
  if (result.action !== "create") throw new Error("expected a create result");
  return parseShortcodeFor("task", result.item.id);
};

/**
 * The shared timeline correlates audit rows (uuids) with the list scope
 * (shortcodes) and adds the declared date fields; a wrong join direction or
 * a window applied to one source but not the other would pass typecheck.
 */
describe("default entity timeline", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const timeline = (
    window: Parameters<typeof parseEntityTimelineInput<"task">>[1]["window"],
    pagination = { pageIndex: 0, pageSize: 200 },
  ) =>
    defaultTimeline(
      context(),
      parseEntityTimelineInput("task", {
        entity: "task",
        filters: {},
        window,
        pagination,
      }),
      executeEntityAs,
    );

  it("retains every committed identifier effect and primary change in native timeline detail", async () => {
    const initial = ["OLD", "KEEP"].map((externalId, index) => ({
      source: "sample",
      kind: "catalog_number" as const,
      externalId,
      url: "https://example.com/catalog",
      isPrimary: index === 0,
    }));
    const created = await executeEntity(context(), {
      action: "create",
      entity: "product",
      data: buildEntity("product", {
        name: "Synthetic catalog sample",
        externalIds: initial,
      }),
    });
    if (created.action !== "create")
      throw new Error("Expected Product create receipt");
    const id = parseShortcodeFor("product", created.item.id);
    await executeEntity(context(), {
      action: "update",
      entity: "product",
      id,
      data: {
        externalIds: [
          {
            op: "remove",
            key: {
              source: "sample",
              kind: "catalog_number",
              externalId: "OLD",
            },
            expect: { isPrimary: true, url: "https://example.com/catalog" },
          },
          {
            op: "replace",
            key: {
              source: "sample",
              kind: "catalog_number",
              externalId: "KEEP",
            },
            value: { isPrimary: true },
            expect: { isPrimary: false, url: "https://example.com/catalog" },
          },
          ...Array.from({ length: 30 }, (_, index) => ({
            op: "add" as const,
            key: {
              source: "sample",
              kind: "catalog_number" as const,
              externalId: `CODE-${index}`,
            },
            value: { url: "https://example.com/catalog" },
          })),
        ],
      },
    });
    const result = await defaultTimeline(
      context(),
      parseEntityTimelineInput("product", {
        entity: "product",
        filters: {},
        window: { order: "desc" },
        pagination: { pageIndex: 0, pageSize: 200 },
      }),
      executeEntityAs,
    );
    const detail = result.groups
      .flatMap((group) => group.events)
      .find(
        (event) => event.kind === "audit:update" && event.link?.id === id,
      )?.detail;
    expect(detail?.length).toBeGreaterThan(500);
    expect(detail).toContain("Removed: sample · Catalog number: OLD");
    expect(detail).toContain("Made primary: sample · Catalog number: KEEP");
    expect(detail).toContain(
      "Added: sample · Catalog number: CODE-29 · Secondary",
    );
  });

  it("emits audit and declared-date events for the scope, ordered and windowed as asked", async () => {
    const today = householdLocalDate();
    const first = await createdTask(context(), {
      name: "Timeline first",
      due: { start: "2026-02-10", end: "2026-02-12" },
    });
    const second = await createdTask(context(), {
      name: "Timeline second",
      due: { start: "2026-05-01", end: null },
    });
    await executeEntity(context(), {
      action: "update",
      entity: "task",
      id: first,
      data: { name: "Timeline first renamed" },
    });

    const desc = await timeline({ order: "desc" });
    expect(desc.groups.map((group) => group.date)).toEqual([
      today,
      "2026-05-01",
      "2026-02-12",
      "2026-02-10",
    ]);
    const todayEvents = desc.groups[0]!.events.map((event) => ({
      kind: event.kind,
      label: event.label,
      detail: event.detail,
      link: event.link,
    }));
    expect(todayEvents).toEqual(
      expect.arrayContaining([
        {
          kind: "audit:create",
          label: "Timeline first renamed",
          detail: "Created",
          link: { entity: "task", id: first },
        },
        {
          kind: "audit:update",
          label: "Timeline first renamed",
          detail: "Updated Name",
          link: { entity: "task", id: first },
        },
        {
          kind: "audit:create",
          label: "Timeline second",
          detail: "Created",
          link: { entity: "task", id: second },
        },
      ]),
    );
    expect(desc.groups[1]!.events).toEqual([
      expect.objectContaining({
        kind: "field:due.start",
        detail: "Due start",
        link: { entity: "task", id: second },
      }),
    ]);
    expect(desc.extent).toEqual({ from: "2026-02-10", to: today });
    expect(desc.stats).toEqual(
      expect.arrayContaining([
        { key: "records", label: "Records", value: "2" },
        { key: "audit", label: "Audit entries", value: "5" },
      ]),
    );
    expect(desc.notes).toEqual([]);

    const asc = await timeline({ order: "asc" });
    expect(asc.groups.map((group) => group.date)).toEqual([
      "2026-02-10",
      "2026-02-12",
      "2026-05-01",
      today,
    ]);

    // The window bounds both sources: today's audit rows fall outside it.
    const windowed = await timeline({
      order: "asc",
      from: "2026-02-11",
      to: "2026-06-01",
    });
    expect(
      windowed.groups.flatMap((group) =>
        group.events.map((event) => [group.date, event.kind]),
      ),
    ).toEqual([
      ["2026-02-12", "field:due.end"],
      ["2026-05-01", "field:due.start"],
    ]);
    expect(windowed.extent).toEqual({ from: "2026-02-12", to: "2026-05-01" });

    // `ids` narrows to the named records without touching the list filters.
    const narrowed = await timeline({ order: "desc", ids: [second] });
    expect(
      narrowed.groups.flatMap((group) => group.events.map((e) => e.link?.id)),
    ).toEqual([second, second, second]);
    expect(narrowed.stats).toEqual(
      expect.arrayContaining([
        { key: "records", label: "Records", value: "1" },
      ]),
    );
  });

  it("builds lifecycle rows from the declared start, milestones, and end keys", async () => {
    const today = householdLocalDate();
    const dated = await createdTask(context(), {
      name: "Lifecycle task",
      due: { start: "2026-03-03", end: "2026-03-09" },
    });
    const undated = await createdTask(context(), { name: "Undated task" });

    const out = await timeline({ order: "asc" });
    const rows = new Map(out.rows?.map((row) => [row.id, row]));
    expect(rows.get(dated)).toEqual({
      id: dated,
      name: "Lifecycle task",
      imageUrl: null,
      link: { entity: "task", id: dated },
      intervals: [{ start: today, end: "2026-03-09", confident: true }],
      markers: expect.arrayContaining([
        expect.objectContaining({ date: today, kind: "field:createdAt" }),
        expect.objectContaining({
          date: "2026-03-03",
          kind: "field:due.start",
        }),
        expect.objectContaining({
          date: "2026-03-09",
          kind: "field:due.end",
        }),
      ]),
    });
    // `createdAt` always dates the row, so an otherwise undated record still
    // gets a lifecycle that starts today and stays open.
    expect(rows.get(undated)?.intervals).toEqual([
      { start: today, end: null, confident: true },
    ]);
  });

  it("pages the scope newest-first with a stable boundary and reports the full count", async () => {
    // One batch with explicit creation times, so the page order is the
    // contract under test rather than insert timing.
    const codes = Array.from({ length: 5 }, (_, index) =>
      testShortcode("task", `page-${index}`),
    );
    await insertEntityFixtures(
      ctx.db,
      task,
      "task",
      codes.map((shortcode, index) => ({
        shortcode,
        name: `Paged ${index}`,
        status: "not_started" as const,
        trade: "other" as const,
        createdAt: new Date(Date.UTC(2026, 0, 1 + index)),
      })),
    );
    const page = async (pageIndex: number) => {
      const out = await timeline({ order: "desc" }, { pageIndex, pageSize: 2 });
      return { out, ids: (out.rows ?? []).map((row) => row.id) };
    };

    const first = await page(0);
    const second = await page(1);
    const last = await page(2);
    expect([first.ids, second.ids, last.ids]).toEqual([
      [codes[4], codes[3]],
      [codes[2], codes[1]],
      [codes[0]],
    ]);
    expect(first.out.meta).toEqual({
      totalCount: 5,
      pageIndex: 0,
      pageSize: 2,
    });
    expect(last.out.meta).toEqual({ totalCount: 5, pageIndex: 2, pageSize: 2 });
    expect(first.out.stats).toEqual(
      expect.arrayContaining([
        { key: "records", label: "Records", value: "2 of 5" },
      ]),
    );
    expect((await page(3)).ids).toEqual([]);
  });
});
