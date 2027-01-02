import { readFileSync } from "node:fs";

import {
  evaluateSectionWhen,
  type OutputKey,
  type PageSurface,
  type ResolvedRecordPage,
} from "@cubby/schemas/record-page";
import { describe, expect, it } from "vite-plus/test";

import {
  overviewRows,
  planDetailPage,
  projectDetailPlacement,
  type PlannedSection,
  type ReadLoad,
} from "~/entity/entity-detail/plan/plan-detail-page";
import { recordSectionLink } from "~/entity/entity-detail/plan/record-section-link";
import type { DetailPresentation } from "~/entity/model/read-presentation";

import { productTable, syntheticPage } from "./record-page.fixture";

const plan = (
  page: ResolvedRecordPage,
  loads: Partial<Record<OutputKey, ReadLoad>>,
  {
    surface = "page",
    can = [],
    presentation,
    ...rest
  }: {
    surface?: PageSurface;
    can?: readonly string[];
    presentation?: DetailPresentation;
    applies?: (sectionId: string) => boolean;
    reveal?: string;
    opening?: "live" | "finished";
  } = {},
) => {
  const canFn = (action: string) => can.includes(action);
  const resolvedPresentation: DetailPresentation = presentation ?? {
    version: 1,
    surface,
    ...projectDetailPlacement({ page, surface, can: canFn }),
  };
  return planDetailPage({
    page,
    surface,
    presentation: resolvedPresentation,
    loadOf: (output) =>
      loads[output] ??
      (output.startsWith("field:") ? { state: "ready" } : { state: "empty" }),
    can: canFn,
    ...rest,
  });
};
const ids = (sections: readonly { id: string }[]) =>
  sections.map(({ id }) => id);

describe("planDetailPage", () => {
  const page = syntheticPage([productTable]);

  it.each<[ReadLoad, string[], "main" | "hidden"]>([
    [{ state: "pending" }, ["products"], "main"],
    [{ state: "error" }, ["products"], "main"],
    [{ state: "ready", count: 2 }, ["products"], "main"],
    [{ state: "empty" }, [], "hidden"],
    [{ state: "ready", count: 0 }, [], "hidden"],
  ])("places a table by its read: %o", (load, main, place) => {
    const planned = plan(page, { "relation:products": load });
    expect(ids(planned.main)).toEqual(main);
    expect(planned.linkTargets.products?.place).toBe(place);
    expect(planned.main[0]?.retry ?? []).toEqual(
      load.state === "error" ? ["relation:products"] : [],
    );
  });

  it("keeps retry beside content that loaded", () => {
    const { side } = plan(page, {
      "relation:children": { state: "error" },
      "relation:products": { state: "ready", count: 1 },
    });
    const connected = side.find(({ id }) => id === "connected");
    expect(connected).toMatchObject({
      state: "error",
      retry: ["relation:children"],
    });
  });

  it("keeps stale content visible beside a refetch error and never hides an empty refetch error", () => {
    const staleError = plan(page, {
      "relation:products": { state: "ready", count: 4, error: true },
    });
    expect(staleError.main[0]).toMatchObject({
      id: "products",
      state: "ready",
      count: 4,
      retry: ["relation:products"],
    });

    const emptyError = plan(page, {
      "relation:products": { state: "ready", count: 0, error: true },
    });
    expect(emptyError.main[0]).toMatchObject({
      id: "products",
      state: "error",
      retry: ["relation:products"],
    });
  });

  it("opens a full tab when a list reports hasMore without a total count", () => {
    const paged = plan(page, {
      "relation:products": { state: "ready", hasMore: true },
    });
    expect(paged.main[0]).toMatchObject({
      id: "products",
      viewAll: "tab",
    });
    expect(paged.tabs[0]).toMatchObject({ id: "products", rows: null });
  });

  it("limits the overview and sends the rest to a tab, or to the page from an inspector", () => {
    const loads = {
      "relation:products": { state: "ready", count: 40 },
    } as const;
    const onPage = plan(page, loads);
    expect(onPage.main[0]).toMatchObject({ rows: 6, viewAll: "tab" });
    expect(onPage.tabs[0]).toMatchObject({ id: "products", rows: null });
    const inspector = plan(page, loads, { surface: "inspector" });
    expect(inspector.main[0]).toMatchObject({ rows: 6, viewAll: "record" });
    expect(inspector.tabs).toEqual([]);
  });

  it.each(["page", "inspector"] as const)(
    "draws a handful over the limit whole, with no other way to it (%s)",
    (surface) => {
      const at = (count: number) =>
        plan(
          page,
          { "relation:products": { state: "ready", count } },
          { surface },
        );
      const whole = at(8);
      expect(whole.main[0]).toMatchObject({ count: 8, viewAll: null });
      expect(whole.tabs).toEqual([]);
      expect(at(10).main[0]?.viewAll).toBeNull();
      expect(at(11).main[0]?.viewAll).not.toBeNull();
      expect([8, 10, 11, undefined].map((n) => overviewRows(6, n))).toEqual([
        null,
        null,
        6,
        6,
      ]);
    },
  );

  it("draws a section only on its own surfaces", () => {
    const webOnly = syntheticPage([
      { ...productTable, surfaces: ["page", "inspector"] },
    ]);
    const loads = {
      "relation:products": { state: "ready", count: 1 },
    } as const;
    expect(ids(plan(webOnly, loads).main)).toEqual(["products"]);
    const native = plan(webOnly, loads, { surface: "native" });
    expect(native.main).toEqual([]);
    // Nothing owns it there, so Connected lists it.
    expect(native.side.find(({ id }) => id === "connected")?.body).toEqual({
      kind: "connected",
      relations: ["children", "products"],
      views: [],
    });
  });

  it("shows a subtree count beside the direct table", () => {
    const counted = syntheticPage([
      {
        kind: "figures",
        id: "figures",
        title: "Figures",
        figures: [
          {
            title: "Products",
            show: "field:computedTotal",
            including: "children",
            jump: "products",
          },
        ],
      },
      productTable,
    ]);
    const planned = plan(counted, {
      "field:computedTotal": { state: "ready" },
      "relation:products": { state: "empty" },
    });
    // The tree has products while this record has none of its own.
    expect(planned.side[0]?.body).toEqual({
      kind: "figures",
      figures: [
        {
          title: "Products",
          output: "field:computedTotal",
          qualifier: "including subcategories",
          jump: "products",
        },
      ],
    });
    expect(planned.linkTargets.products?.place).toBe("hidden");
  });

  it("draws two relations to one record type separately", () => {
    const sellers = syntheticPage([productTable], {
      detailFields: ["name"],
      relations: [
        ...["seller", "brand"].map((key) => ({
          key,
          label: key,
          target: "vendor",
          cardinality: "one" as const,
          connectable: true,
          counted: true,
          field: null,
        })),
        {
          key: "products",
          label: "Products",
          target: "product",
          cardinality: "many",
          connectable: true,
          counted: true,
          field: null,
        },
      ],
    });
    const { side } = plan(sellers, {
      "relation:seller": { state: "ready", count: 1 },
      "relation:brand": { state: "ready", count: 1 },
    });
    expect(side.find(({ id }) => id === "connected")?.body).toEqual({
      kind: "connected",
      relations: ["seller", "brand"],
      views: [],
    });
  });

  it("offers the first record at zero, to a member who may create it", () => {
    const empty = { "relation:products": { state: "empty" } } as const;
    const can = ["create:product"];
    expect(plan(page, empty, { can }).more).toContainEqual({
      kind: "add",
      id: "products",
      title: "Products",
      actions: ["create:product"],
    });
    expect(plan(page, empty).more).toEqual([{ kind: "all" }]);
    expect(ids(plan(page, empty, { can, reveal: "products" }).main)).toEqual([
      "products",
    ]);

    const kept = syntheticPage([
      { ...productTable, whenEmpty: "create:product" },
    ]);
    expect(plan(kept, empty, { can }).main[0]).toMatchObject({
      id: "products",
      state: "empty",
      emptyActions: ["create:product"],
    });
    expect(plan(kept, empty).main).toEqual([]);
  });

  it("orders by weight, not by a workflow's opening", () => {
    const run = syntheticPage([
      {
        kind: "custom",
        id: "trace",
        title: "Trace",
        weight: "evidence",
        selfReporting: false,
        draws: ["view:trace"],
      },
      productTable,
      {
        kind: "custom",
        id: "workflow",
        title: "Work",
        weight: "answer",
        workflow: true,
        draws: ["view:workflow"],
      },
    ]);
    const loads = {
      "view:trace": { state: "ready" },
      "relation:products": { state: "ready", count: 1 },
    } as const;
    for (const opening of ["live", "finished"] as const) {
      const { main } = plan(run, loads, { opening });
      expect(ids(main)).toEqual(["workflow", "products", "trace"]);
      expect(main.map((section) => section.opening)).toEqual([
        opening,
        null,
        null,
      ]);
      expect(main[2]?.folded).toBe(true);
    }
  });

  it("sends Add for an empty tab-only section from an inspector to the page that draws it", () => {
    const tabbed = syntheticPage([{ ...productTable, tab: "always" }]);
    const loads = { "relation:products": { state: "empty" } } as const;
    const can = ["create:product"];
    const inspector = plan(tabbed, loads, { surface: "inspector", can });
    expect(inspector.more).toEqual([
      { kind: "section", id: "products", title: "Products" },
    ]);
    expect(plan(tabbed, loads, { can }).more).toContainEqual({
      kind: "add",
      id: "products",
      title: "Products",
      actions: can,
    });
    // A member who cannot add is not sent to look at nothing.
    expect(plan(tabbed, loads, { surface: "inspector" }).more).toEqual([]);
  });

  it("keeps the full view of a list whose next read failed", () => {
    const failed = plan(page, {
      "relation:products": { state: "error", hasMore: true },
    });
    expect(failed.main[0]).toMatchObject({ state: "error", viewAll: "tab" });
    expect(ids(failed.tabs)).toEqual(["products"]);
  });

  it("keeps a figure whose report has a number but no rows, and hides the rows", () => {
    const report = "report:vendor.mail-search" as const;
    const mail = syntheticPage([
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [{ title: "Emails", show: report, jump: "mail" }],
      },
      {
        kind: "report",
        id: "mail",
        title: "Mail",
        report: "vendor.mail-search",
      },
    ]);
    const stated = plan(mail, { [report]: { state: "empty", figure: true } });
    expect(stated.side[0]).toMatchObject({ id: "totals", state: "ready" });
    expect(ids(stated.hidden)).toContain("mail");
    const silent = plan(mail, { [report]: { state: "empty" } });
    expect(ids(silent.hidden)).toEqual(
      expect.arrayContaining(["totals", "mail"]),
    );
  });

  it("keeps a table somebody asks about at its known zero", () => {
    const asked = plan(page, {
      "relation:products": { state: "ready", count: 0, kept: true },
    });
    expect(asked.main[0]).toMatchObject({ id: "products", count: 0 });
  });

  const planFiveTabs = (options?: Parameters<typeof plan>[2]) => {
    const five = syntheticPage(
      ["a", "b", "c", "d", "e"].map((id) => ({
        kind: "custom" as const,
        id,
        title: id,
        tab: "always" as const,
        draws: [`view:${id}` as const],
      })),
    );
    return plan(
      five,
      Object.fromEntries(
        ["a", "b", "c", "d", "e"].map((id) => [
          `view:${id}`,
          { state: "ready" },
        ]),
      ),
      options,
    );
  };

  it("gives a section the record lacks no tab, slot or More entry", () => {
    const planned = planFiveTabs({ applies: (id) => id !== "b" });
    const every = [
      ...ids(planned.tabs),
      ...planned.more.flatMap((item) => ("id" in item ? [item.id] : [])),
    ];
    expect(ids(planned.tabs)).toEqual(["a", "c", "d", "e"]);
    expect(every).not.toContain("b");
    expect(planned.linkTargets.b?.place).toBe("hidden");
  });

  it("puts tabs past the limit in More", () => {
    const planned = planFiveTabs();
    expect(ids(planned.tabs)).toEqual(["a", "b", "c", "d"]);
    expect(planned.more[0]).toEqual({ kind: "section", id: "e", title: "e" });
    expect(planned.linkTargets.e?.place).toBe("tab");
  });

  it("keeps an empty answer report section visible in the main column", () => {
    const page = syntheticPage([
      {
        kind: "report",
        id: "attempts",
        title: "Attempts",
        weight: "answer",
        report: "imageJob.attempts",
      },
      {
        kind: "report",
        id: "extra",
        title: "Extra",
        weight: "content",
        report: "image.associations",
      },
    ]);
    const planned = plan(page, {
      "report:imageJob.attempts": { state: "empty" },
      "report:image.associations": { state: "empty" },
    });
    expect(ids(planned.main)).toEqual(["attempts"]);
    expect(planned.linkTargets.attempts?.place).toBe("main");
    expect(planned.linkTargets.extra?.place).toBe("hidden");
  });
});

describe("projectDetailPlacement", () => {
  it("projects static placement in weight order and honors applies/when predicates", () => {
    const page = syntheticPage([
      {
        kind: "custom",
        id: "trace",
        title: "Trace",
        weight: "evidence",
        selfReporting: false,
        when: { path: "status", op: "eq", value: "completed" },
        draws: ["view:trace"],
      },
      {
        kind: "report",
        id: "answer-report",
        title: "Summary",
        weight: "answer",
        report: "imageJob.attempts",
      },
      {
        ...productTable,
        tab: "always",
        whenEmpty: "create:product",
      },
    ]);

    const completed = projectDetailPlacement({
      page,
      surface: "page",
      can: (action) => ["edit", "create:product"].includes(action),
      applies: (_id, section) =>
        evaluateSectionWhen(section.when, { status: "completed" }),
    });
    expect(completed.actions).toEqual(["edit"]);
    const mainIds = completed.sections
      .filter((s) => s.place === "main")
      .map((s) => s.id);
    expect(mainIds.indexOf("answer-report")).toBeLessThan(
      mainIds.indexOf("trace"),
    );
    expect(
      completed.sections.find((s) => s.id === "answer-report"),
    ).toMatchObject({
      place: "main",
      folded: false,
      keepWhenEmpty: true,
    });
    expect(completed.sections.find((s) => s.id === "trace")).toMatchObject({
      place: "main",
      folded: true,
      keepWhenEmpty: false,
    });
    expect(completed.sections.find((s) => s.id === "products")).toMatchObject({
      place: "tab",
      folded: false,
      keepWhenEmpty: true,
      emptyActions: ["create:product"],
    });

    const running = projectDetailPlacement({
      page,
      surface: "page",
      can: (action) => ["edit", "create:product"].includes(action),
      applies: (_id, section) =>
        evaluateSectionWhen(section.when, { status: "running" }),
    });
    expect(running.sections.map((s) => s.id)).not.toContain("trace");

    // Inspector maps tab-only sections to "record" while retaining allowed emptyActions.
    const inspector = projectDetailPlacement({
      page,
      surface: "inspector",
      can: (action) => action === "create:product",
    });
    expect(inspector.sections.find((s) => s.id === "products")).toMatchObject({
      place: "record",
      emptyActions: ["create:product"],
    });
  });

  it("feeds server DetailPresentation cleanly into planDetailPage across surfaces", () => {
    const page = syntheticPage([{ ...productTable, tab: "always" }]);
    const can = (action: string) => action === "create:product";
    const loads: Partial<Record<OutputKey, ReadLoad>> = {
      "relation:products": { state: "empty" },
    };
    const loadOf = (output: OutputKey) =>
      loads[output] ??
      (output.startsWith("field:") ? { state: "ready" } : { state: "empty" });

    for (const surface of ["page", "inspector", "native"] as const) {
      const projected = projectDetailPlacement({ page, surface, can });
      const planned = planDetailPage({
        page,
        surface,
        presentation: { version: 1, surface, ...projected },
        loadOf,
        can,
      });
      expect(planned.linkTargets.products?.place).toBe("hidden");
      expect(planned.more).toContainEqual(
        surface === "inspector"
          ? { kind: "section", id: "products", title: "Products" }
          : {
              kind: "add",
              id: "products",
              title: "Products",
              actions: ["create:product"],
            },
      );
    }
  });
});

it("links only to sections the entity has", () => {
  expect(recordSectionLink("vendor", "VEN-TEST", "activity")).toMatchObject({
    params: { shortcode: "VEN-TEST" },
    hash: "activity",
  });
  // @ts-expect-error -- a vendor has no such section
  recordSectionLink("vendor", "VEN-TEST", "no-such-section");
  const either = (entity: "vendor" | "recipe") => {
    recordSectionLink(entity, "VEN-TEST", "activity");
    // @ts-expect-error -- only a recipe has a workflow section
    recordSectionLink(entity, "VEN-TEST", "workflow");
  };
  expect(() => either("vendor")).not.toThrow();
});

describe("planDetailPage golden vectors (shared with Swift)", () => {
  const vectorPath = new URL(
    "../../../../packages/schemas/golden-vectors/detail-page-plan.json",
    import.meta.url,
  );
  const { cases } = JSON.parse(readFileSync(vectorPath, "utf8")) as {
    cases: {
      name: string;
      page: ResolvedRecordPage;
      presentation: DetailPresentation;
      loads: Record<string, ReadLoad>;
      can: string[];
      opening: "live" | "finished" | null;
      reveal: string | null;
      expected: unknown;
    }[];
  };

  const serialize = (section: PlannedSection) => ({
    id: section.id,
    title: section.title,
    state: section.state,
    bodyKind: section.body.kind,
    retry: section.retry,
    count: section.count,
    rows: section.rows,
    viewAll: section.viewAll,
    folded: section.folded,
    emptyActions: section.emptyActions,
    opening: section.opening,
    ...(section.body.kind === "figures"
      ? {
          figureOutputs: section.body.figures.map((figure) => figure.output),
          figureJumps: section.body.figures.map((figure) => figure.jump),
          figureQualifiers: section.body.figures.map(
            (figure) => figure.qualifier,
          ),
        }
      : section.body.kind === "facts" || section.body.kind === "details"
        ? { fields: section.body.fields }
        : section.body.kind === "connected"
          ? { relations: section.body.relations }
          : {}),
  });

  it("matches every native golden vector", () => {
    expect(cases.length).toBeGreaterThan(0);
    for (const vector of cases) {
      const actual = planDetailPage({
        page: vector.page,
        surface: "native",
        presentation: vector.presentation,
        loadOf: (output) => vector.loads[output],
        can: (action) => vector.can.includes(action),
        opening: vector.opening ?? undefined,
        reveal: vector.reveal ?? undefined,
      });
      expect({
        name: vector.name,
        plan: {
          header: actual.header,
          main: actual.main.map(serialize),
          side: actual.side.map(serialize),
          tabs: actual.tabs.map(serialize),
          moreTabs: actual.moreTabs.map(serialize),
          more: actual.more,
          linkTargets: actual.linkTargets,
        },
      }).toEqual({ name: vector.name, plan: vector.expected });
    }
  });
});
