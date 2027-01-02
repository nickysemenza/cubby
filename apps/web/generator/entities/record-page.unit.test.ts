import vendorAccount from "@cubby/schemas/compiler/entity-definitions/21-vendorAccount.entity";
import { sectionShows } from "@cubby/schemas/record-page";
import { describe, expect, it } from "vite-plus/test";

import { compileEntityDeclarations } from "./compile.ts";
import { loadEntityDeclarationBundle } from "./declarations.ts";
import { productTable, syntheticPage } from "./record-page.fixture.ts";

const facts = (id: string, fields: string[], over = {}) => ({
  kind: "facts" as const,
  id,
  title: id,
  fields,
  ...over,
});

const totals = (figure: { title: string; show: string; jump?: string }) => ({
  kind: "figures" as const,
  id: "totals",
  title: "Totals",
  figures: [figure as never],
});
const mail = (over = {}) => ({
  kind: "report" as const,
  id: "mail",
  title: "Mail",
  report: "vendor.mail-search" as const,
  ...over,
});
const closed = (over: object) => ({
  kind: "custom" as const,
  id: "log",
  title: "Log",
  weight: "evidence" as const,
  draws: ["view:log" as const],
  ...over,
});
/** One many relation whose list the graph cannot count. */
const uncounted = (key: string) => [
  {
    key,
    label: key,
    target: "product",
    cardinality: "many" as const,
    connectable: true,
    counted: false,
    field: null,
  },
];

describe("resolveRecordPage refuses", () => {
  it.each<[string, () => unknown, RegExp]>([
    [
      "a second owner",
      () =>
        syntheticPage([facts("about", ["notes"]), facts("extra", ["notes"])]),
      /productCategory\.presentation\.sections: section "about" and section "extra" both draw field:notes on the record page/u,
    ],
    [
      "another entity's report",
      () => syntheticPage([mail()], { reports: ["product.labels"] }),
      /section "mail" names report vendor\.mail-search, which does not answer for one productCategory\. .*own record reports: product\.labels/u,
    ],
    [
      "a read of another entity's report",
      () =>
        syntheticPage(
          [closed({ selfReporting: false, reads: ["report:product.sellers"] })],
          { reports: [] },
        ),
      /section "log" names report product\.sellers, .*it has none/u,
    ],
    [
      "a fact the header already shows",
      () => syntheticPage([facts("about", ["name"])]),
      /the page header and section "about" both draw field:name/u,
    ],
    [
      "a second name for an owned output",
      () =>
        syntheticPage(
          [facts("parent-facts", ["parentId"]), facts("place", ["position"])],
          { sameOutput: [["field:parentId", "field:position"]] },
        ),
      /"parent-facts" and section "place" both draw field:position \(same output as field:parentId\)/u,
    ],
    [
      "a count of a table on the page that does not jump to it",
      () =>
        syntheticPage([
          {
            kind: "figures",
            id: "figures",
            title: "Figures",
            figures: [{ title: "Products", show: "relation:products" }],
          },
          productTable,
        ]),
      /both draw relation:products .* make a figure a digest with `jump`/u,
    ],
    [
      "a report nobody draws",
      () => syntheticPage([], { reports: ["vendor.mail-search"] }),
      /no section draws report:vendor\.mail-search/u,
    ],
    [
      "a quality rule pointing at a missing section",
      () =>
        syntheticPage([], {
          checks: [{ id: "has-seller", placement: { section: "sellers" } }],
        }),
      /quality rule has-seller points at section "sellers"/u,
    ],
    [
      "a quality rule with no placement",
      () =>
        syntheticPage([], { checks: [{ id: "has-seller", placement: null }] }),
      /quality rule has-seller has no placement/u,
    ],
    [
      "a jump to nowhere",
      () =>
        syntheticPage([
          {
            kind: "figures",
            id: "figures",
            title: "Figures",
            figures: [
              { title: "Total", show: "field:computedTotal", jump: "ledger" },
            ],
          },
        ]),
      /jumps to "ledger", which is not a section/u,
    ],
    [
      "an unknown field or relation",
      () => syntheticPage([facts("about", ["colour"])]),
      /names field colour, which is not a readable field/u,
    ],
    ...(
      [
        ["a generic section's id", "details"],
        ["reserved navigation, machinery and alias section ids", "overview"],
        ["all as a section id", "all"],
        ["machinery section id provenance", "provenance"],
        ["machinery section id operator", "operator"],
        ["retained alias images", "images"],
        ["retained alias relations", "relations"],
      ] as const
    ).map(([label, id]): [string, () => unknown, RegExp] => [
      label,
      () => syntheticPage([facts(id, ["notes"])]),
      /reserved section id/u,
    ]),
    [
      "a figure jumping to itself",
      () =>
        syntheticPage([
          {
            kind: "figures",
            id: "totals",
            title: "Totals",
            figures: [
              { title: "Total", show: "field:computedTotal", jump: "totals" },
            ],
          },
        ]),
      /non-figure detail section/u,
    ],
    [
      "two figures jumping to each other",
      () =>
        syntheticPage([
          {
            kind: "figures",
            id: "totals-a",
            title: "Totals A",
            figures: [
              { title: "Total", show: "field:computedTotal", jump: "totals-b" },
            ],
          },
          {
            kind: "figures",
            id: "totals-b",
            title: "Totals B",
            figures: [
              { title: "Total", show: "field:computedTotal", jump: "totals-a" },
            ],
          },
        ]),
      /non-figure detail section/u,
    ],
    [
      "repeated canonical draws within a section",
      () =>
        syntheticPage([facts("about", ["parentId", "position"])], {
          sameOutput: [["field:parentId", "field:position"]],
        }),
      /draws field:position \(same output as field:parentId\) more than once/u,
    ],
    [
      "duplicate field within one facts section",
      () => syntheticPage([facts("about", ["notes", "notes"])]),
      /draws field:notes more than once/u,
    ],
    [
      "a figure claiming photos",
      () =>
        syntheticPage([
          {
            kind: "figures",
            id: "totals",
            title: "Totals",
            figures: [{ title: "Photos", show: "photos" as never }],
          },
        ]),
      /figures can only show/u,
    ],
    [
      "a figures section placed in the main column",
      () =>
        syntheticPage([
          {
            kind: "figures",
            id: "totals",
            title: "Totals",
            weight: "content" as never,
            figures: [{ title: "Total", show: "field:computedTotal" }],
          },
        ]),
      /reference/u,
    ],
    [
      "more than three figures across the page",
      () =>
        syntheticPage([
          {
            kind: "figures",
            id: "totals-a",
            title: "Totals A",
            figures: [
              { title: "Total", show: "field:computedTotal" },
              { title: "Notes", show: "field:notes" },
            ],
          },
          {
            kind: "figures",
            id: "totals-b",
            title: "Totals B",
            figures: [
              { title: "Position", show: "field:position" },
              { title: "Parent", show: "field:parentId" },
            ],
          },
        ]),
      /at most 3 figures/u,
    ],
    ...["tabpanel", "side-details", "tab-overview", "tab-notes"].map(
      (id): [string, () => unknown, RegExp] => [
        `${id}, which the page uses as a DOM id`,
        () => syntheticPage([facts(id, ["notes"])]),
        /reserved section id/u,
      ],
    ),
    [
      "a workflow in the side column",
      () =>
        syntheticPage([
          {
            kind: "custom",
            id: "work",
            title: "Work",
            weight: "reference",
            workflow: true,
            draws: ["view:work"],
          },
        ]),
      /workflow .*side column/u,
    ],
    [
      "a jump to a generic section the page does not have",
      () =>
        syntheticPage([
          totals({
            title: "Total",
            show: "field:computedTotal",
            jump: "photos",
          }),
        ]),
      /jumps to "photos", which is not on the record page/u,
    ],
    [
      "a jump to a section missing on one surface",
      () =>
        syntheticPage([
          totals({
            title: "Total",
            show: "field:computedTotal",
            jump: "about",
          }),
          facts("about", ["notes"], { surfaces: ["page", "inspector"] }),
        ]),
      /jumps to "about", which is not on the native page/u,
    ],
    [
      "a report drawn on only some surfaces",
      () =>
        syntheticPage([mail({ surfaces: ["page"] })], {
          reports: ["vendor.mail-search"],
        }),
      /no section draws report:vendor\.mail-search on the inspector or native page.*leftOut/u,
    ],
    [
      "a relation Connected cannot list and nobody draws",
      () =>
        syntheticPage([], {
          relations: [
            {
              key: "archive",
              label: "Archive",
              target: "product",
              cardinality: "many",
              connectable: false,
              counted: false,
              field: null,
            },
          ],
        }),
      /no section draws relation:archive/u,
    ],
    [
      "an exclusion for an output the surface still draws",
      () =>
        syntheticPage([mail()], {
          reports: ["vendor.mail-search"],
          leftOut: [
            {
              output: "report:vendor.mail-search",
              surfaces: ["native"],
              reason: "Synthetic",
            },
          ],
        }),
      /leftOut names report:vendor\.mail-search on the native page, but section "mail" draws it/u,
    ],
    [
      "an exclusion for an output the record does not have",
      () =>
        syntheticPage([], {
          leftOut: [
            {
              output: "report:vendor.mail-search",
              surfaces: ["native"],
              reason: "Synthetic",
            },
          ],
        }),
      /leftOut names report:vendor\.mail-search, which the record page never has to draw/u,
    ],
    [
      "a figure counting a relation nobody can count",
      () =>
        syntheticPage(
          [totals({ title: "Products", show: "relation:products" })],
          { relations: uncounted("products") },
        ),
      /figure "Products" .* counts relation:products, which has no exact count/u,
    ],
    [
      "a figure over a paged report",
      () =>
        syntheticPage([
          totals({ title: "Changes", show: "report:run.changes" }),
        ]),
      /figure "Changes" .* shows report:run\.changes, which loads a page at a time/u,
    ],
    [
      "a read the page cannot make",
      () =>
        syntheticPage(
          [
            {
              kind: "custom",
              id: "summary",
              title: "Summary",
              draws: ["view:summary"],
              reads: ["relation:products"],
            },
          ],
          { relations: uncounted("products") },
        ),
      /section "summary" reads relation:products, which only the section drawing it can load/u,
    ],
    [
      "a closed section only its own component can read, without saying how",
      () => syntheticPage([closed({})]),
      /section "log" starts folded .*selfReporting/u,
    ],
    [
      "a self-report the page would ignore",
      () =>
        syntheticPage([
          closed({ draws: ["field:notes"], selfReporting: true }),
        ]),
      /section "log" sets selfReporting, but the page reads everything it draws/u,
    ],
    [
      "loading on opening in a section that starts open",
      () =>
        syntheticPage(
          [mail({ loadOnOpen: { reason: "Grows with the mailbox." } })],
          { reports: ["vendor.mail-search"] },
        ),
      /section "mail" sets loadOnOpen, but it starts open/u,
    ],
    [
      "loading on opening with no report to wait for",
      () =>
        syntheticPage([
          closed({
            draws: ["field:notes"],
            loadOnOpen: { reason: "Grows with the log." },
          }),
        ]),
      /section "log" sets loadOnOpen, but the page loads no report for it/u,
    ],
    [
      "an empty table offering a record it cannot add",
      () => syntheticPage([{ ...productTable, whenEmpty: "create:vendor" }]),
      /section "products" keeps create:vendor, but its table adds product/u,
    ],
    [
      "an empty table that cannot add at all",
      () =>
        syntheticPage(
          [{ ...productTable, whenEmpty: "create:product" }],
          {},
          { seed: null },
        ),
      /section "products" keeps create:product, but its table cannot add/u,
    ],
    [
      "facts that offer to create a record",
      () =>
        syntheticPage([
          facts("about", ["notes"], { whenEmpty: "create:product" }),
        ]),
      /section "about" keeps create:product, but only a table, report with create, or custom section can add/u,
    ],
  ])("%s", (_name, resolve, message) => {
    expect(resolve).toThrow(message);
  });
});

describe("resolveRecordPage", () => {
  it("accepts a surface left out on purpose, with its reason", () => {
    const page = syntheticPage([mail({ surfaces: ["page", "inspector"] })], {
      reports: ["vendor.mail-search"],
      leftOut: [
        {
          output: "report:vendor.mail-search",
          surfaces: ["native"],
          reason: "The phone links to the mailbox instead.",
        },
      ],
    });
    expect(page.sections[0]?.surfaces).toEqual(["page", "inspector"]);
  });

  it("resolves a closed section's own answer about reporting", () => {
    const of = (selfReporting: boolean) =>
      syntheticPage([closed({ selfReporting })]).sections[0];
    expect(of(true)).toMatchObject({ folded: true, selfReporting: true });
    expect(of(false)).toMatchObject({ folded: true, selfReporting: false });
    // A closed section the page can read needs to say nothing.
    expect(
      syntheticPage([{ ...productTable, weight: "evidence" }]).sections[0],
    ).toMatchObject({ folded: true, selfReporting: false });
  });

  it("accepts a workflow in the main column or a tab of its own", () => {
    const work = {
      kind: "custom" as const,
      id: "work",
      title: "Work",
      workflow: true,
      draws: ["view:work" as const],
    };
    expect(
      syntheticPage([{ ...work, weight: "evidence" }]).sections[0]?.folded,
    ).toBe(true);
    expect(
      syntheticPage([{ ...work, weight: "reference", tab: "always" }])
        .sections[0]?.tab,
    ).toBe(true);
  });

  it("allows one owner per surface, and sharing a read", () => {
    const page = syntheticPage([
      facts("about", ["notes"], { surfaces: ["page", "inspector"] }),
      facts("about-native", ["notes"], { surfaces: ["native"] }),
      {
        kind: "custom",
        id: "summary",
        title: "Summary",
        draws: ["view:summary"],
        reads: ["field:notes"],
      },
    ]);
    expect(page.sections.map(({ id }) => id)).toEqual([
      "about",
      "about-native",
      "summary",
      "details",
      "connected",
      "documents",
      "activity",
    ]);
  });

  it("leaves two links to one record type apart in the remainder", () => {
    const shown = syntheticPage([facts("sold-by", ["sellerId"])], {
      detailFields: ["name", "sellerId"],
    });
    // The seller field links to the seller; nothing shows the brand yet.
    expect(shown.remainder.page.relations).toEqual([
      "parent",
      "brand",
      "children",
      "products",
    ]);
  });

  const directRelationSections = [
    "seller",
    "parent",
    "brand",
    "children",
    "products",
  ].map((relation) => ({
    kind: "custom" as const,
    id: relation,
    title: relation,
    draws: [`relation:${relation}` as const],
  }));

  it("keeps Connected for links no single relation reaches", () => {
    // Every direct relation has a table, so only a view through them is left.
    const shown = (indirectViews: string[]) =>
      syntheticPage(directRelationSections, { indirectViews });
    expect(shown([]).sections.map(({ id }) => id)).not.toContain("connected");
    const kept = shown(["vendors"]);
    const connected = kept.sections.find(({ id }) => id === "connected");
    expect(connected?.draws).toEqual(["records:vendors"]);
    if (!connected) throw new Error("Connected is missing");
    expect(sectionShows(kept, connected, "page")).toEqual(["records:vendors"]);
  });

  it("keeps in Connected the records a figure only counts", () => {
    const page = syntheticPage(
      [
        {
          kind: "figures",
          id: "counts",
          title: "Counts",
          figures: [
            { title: "Vendors", show: "records:vendors" },
            { title: "Products", show: "relation:products" },
          ],
        },
      ],
      { indirectViews: ["vendors"] },
    );
    expect(page.remainder.page.indirect).toEqual(["records:vendors"]);
    expect(page.remainder.page.relations).toContain("products");
  });

  it("keeps an indirect view in Connected on surfaces without a dedicated owner", () => {
    const page = syntheticPage(
      [
        ...directRelationSections,
        {
          kind: "custom" as const,
          id: "page-vendors",
          title: "Vendors",
          surfaces: ["page"] as const,
          draws: ["records:vendors" as const],
        },
      ],
      { indirectViews: ["vendors"] },
    );
    const connected = page.sections.find(({ id }) => id === "connected");
    expect(connected?.surfaces).toEqual(["inspector", "native"]);
    if (!connected) throw new Error("Connected is missing");
    expect(sectionShows(page, connected, "page")).toEqual([]);
    expect(sectionShows(page, connected, "inspector")).toEqual([
      "records:vendors",
    ]);
    expect(sectionShows(page, connected, "native")).toEqual([
      "records:vendors",
    ]);
  });

  it("keeps only the first unclaimed sameOutput field in Details and stored-updates", () => {
    const inDetails = syntheticPage([], {
      sameOutput: [["field:parentId", "field:position"]],
    });
    expect(inDetails.remainder.page.fields).toContain("parentId");
    expect(inDetails.remainder.page.fields).not.toContain("position");

    const inStored = syntheticPage(
      [
        {
          kind: "facts",
          id: "setup",
          title: "Setup",
          fields: "stored-updates",
        },
      ],
      { sameOutput: [["field:parentId", "field:position"]] },
    );
    const setup = inStored.sections.find(({ id }) => id === "setup");
    expect(setup?.body.kind === "facts" ? setup.body.fields : []).toContain(
      "parentId",
    );
    expect(setup?.body.kind === "facts" ? setup.body.fields : []).not.toContain(
      "position",
    );
    expect(inStored.remainder.page.fields).not.toContain("position");
  });

  it("gives stored-updates only what no other section owns", () => {
    const page = syntheticPage([
      facts("about", ["notes"]),
      {
        kind: "facts",
        id: "setup",
        title: "Setup",
        fields: "stored-updates",
      },
    ]);
    expect(page.sections[1]?.body).toEqual({
      kind: "facts",
      fields: ["parentId", "sellerId", "brandId", "position"],
    });
    expect(page.remainder.page.fields).toEqual(["computedTotal"]);
  });

  it("sends quality rules to whichever section owns the evidence", () => {
    const page = syntheticPage([facts("about", ["notes"])], {
      photos: "gallery",
      checks: [
        { id: "named", placement: { field: "name" } },
        { id: "noted", placement: { field: "notes" } },
        { id: "placed", placement: { field: "position" } },
        { id: "pictured", placement: { section: "images" } },
      ],
    });
    expect(
      Object.fromEntries(
        Object.entries(page.quality).map(([id, place]) => [id, place.page]),
      ),
    ).toEqual({
      named: "header",
      noted: "about",
      placed: "details",
      pictured: "photos",
    });
  });
});

/** One real declaration, rewritten, through the whole compiler. */
describe("a compiled declaration", () => {
  const compiled = async (sections: readonly object[]) => {
    const { declarations } = await loadEntityDeclarationBundle();
    return compileEntityDeclarations(
      declarations.map((declaration) =>
        declaration.key === "vendorAccount"
          ? {
              ...vendorAccount,
              presentation: {
                ...vendorAccount.presentation,
                sections,
                sameOutput: [],
              },
            }
          : declaration,
      ),
    ).find(({ key }) => key === "vendorAccount")?.inspector;
  };
  const about = {
    kind: "facts",
    id: "about",
    title: "About",
    fields: "stored-updates",
  };

  it("keeps its derived tables", async () => {
    const inspector = await compiled([about]);
    expect(
      inspector?.page?.sections.flatMap(({ body }) =>
        body.kind === "relation" && body.derived ? [body.relation] : [],
      ),
    ).toEqual(["purchases", "emails", "runs"]);
  });

  it("names the entity when two sections own a field", async () => {
    await expect(
      compiled([
        { ...about, fields: ["lastRunAt"] },
        { ...about, id: "names", fields: ["lastRunAt"] },
      ]),
    ).rejects.toThrow(
      /vendorAccount\.presentation\.sections: section "about" and section "names" both draw field:lastRunAt/u,
    );
  });

  it("resolves embeddedColumns with back-reference removal, explicit overrides, and missing-set failure", async () => {
    const { declarations } = await loadEntityDeclarationBundle();
    const withVendorAccountSections = (
      sections: readonly object[],
      mutateTarget?: (declaration: (typeof declarations)[number]) => object,
    ) =>
      compileEntityDeclarations(
        declarations.map((declaration) => {
          if (declaration.key === "vendorAccount") {
            return {
              ...vendorAccount,
              presentation: {
                ...vendorAccount.presentation,
                sections,
                sameOutput: [],
              },
            };
          }
          return mutateTarget ? mutateTarget(declaration) : declaration;
        }),
      );

    // 1. Inherited section gets target embeddedColumns; back-reference is dropped when present.
    const inherited = withVendorAccountSections([
      about,
      {
        kind: "relation",
        id: "runs",
        title: "Runs",
        relation: "runs",
        filter: { descriptor: "vendorAccountId" },
      },
    ]);
    const vaInspector = inherited.find(
      ({ key }) => key === "vendorAccount",
    )?.inspector;
    const vendorInspector = inherited.find(
      ({ key }) => key === "vendor",
    )?.inspector;
    const runTarget = inherited.find(({ key }) => key === "run")?.inspector;
    const vaRunsSection = vaInspector?.page?.sections.find(
      ({ id }) => id === "runs",
    );
    if (vaRunsSection?.body.kind !== "relation")
      throw new Error("Expected runs relation section on vendorAccount");
    expect(vaRunsSection.body.columns).toEqual(runTarget?.list.embeddedColumns);
    expect(vaRunsSection.body.plan.columns).toEqual(
      runTarget?.list.embeddedColumns,
    );

    // Vendor -> runs filters by direct back-reference `vendorId`, which is dropped from inherited embeddedColumns.
    const vendorRunsSection = vendorInspector?.page?.sections.find(
      ({ id }) => id === "runs",
    );
    if (vendorRunsSection?.body.kind !== "relation")
      throw new Error("Expected runs relation section on vendor");
    expect(vendorRunsSection.body.plan.backReferenceColumn).toBe("vendorId");
    expect(vendorRunsSection.body.columns).toEqual(
      runTarget?.list.embeddedColumns?.filter((col) => col !== "vendorId"),
    );
    expect(vendorRunsSection.body.columns).not.toContain("vendorId");

    // 2. Explicit `columns` stays literal as an override (even if it includes backReferenceColumn).
    const overridden = withVendorAccountSections([
      about,
      {
        kind: "relation",
        id: "runs",
        title: "Runs",
        relation: "runs",
        filter: { descriptor: "vendorAccountId" },
        columns: ["displayStatus", "startedAt"],
      },
    ]).find(({ key }) => key === "vendorAccount")?.inspector;
    const overriddenRuns = overridden?.page?.sections.find(
      ({ id }) => id === "runs",
    );
    if (overriddenRuns?.body.kind !== "relation")
      throw new Error("Expected overridden runs relation section");
    expect(overriddenRuns.body.columns).toEqual(["displayStatus", "startedAt"]);
    expect(overriddenRuns.body.plan.columns).toEqual([
      "displayStatus",
      "startedAt",
    ]);

    // 3. A target without `embeddedColumns` fails generation when a section inherits from it.
    expect(() =>
      withVendorAccountSections(
        [
          about,
          {
            kind: "relation",
            id: "runs",
            title: "Runs",
            relation: "runs",
            filter: { descriptor: "vendorAccountId" },
          },
        ],
        (declaration) => {
          if (declaration.key !== "run") return declaration;
          const presentation = declaration.presentation as {
            list: Record<string, unknown>;
          };
          return {
            ...declaration,
            presentation: {
              ...presentation,
              list: { ...presentation.list, embeddedColumns: null },
            },
          };
        },
      ),
    ).toThrow(/run declares no presentation\.list\.embeddedColumns/u);
  });

  it("propagates when, report options, and relation.createSeed into the resolved page", () => {
    const page = syntheticPage(
      [
        {
          kind: "report",
          id: "reconciliation",
          title: "Reconciliation",
          report: "purchase.reconciliation",
          explains: "computedTotal",
          raiseWarnings: true,
          statedChecks: ["paperwork_mismatch"],
          when: { path: "computedTotal", op: "gt", value: 0 },
        },
        {
          kind: "report",
          id: "prices",
          title: "Prices",
          report: "product.prices",
          whenEmpty: "create:price",
          create: {
            entity: "price",
            intent: "capture",
            label: "Add price",
            seed: { productId: { from: "id" } },
          },
        },
        {
          ...productTable,
          createSeed: {
            sellerId: { from: "sellerId" },
            notes: { value: "seeded" },
          },
        },
      ],
      {
        reports: ["purchase.reconciliation", "product.prices"],
        checks: [
          {
            id: "paperwork_mismatch",
            placement: { section: "reconciliation" },
          },
        ],
      },
    );

    const reconciliation = page.sections.find(
      ({ id }) => id === "reconciliation",
    );
    expect(reconciliation?.when).toEqual({
      path: "computedTotal",
      op: "gt",
      value: 0,
    });
    expect(reconciliation?.body).toEqual({
      kind: "report",
      report: "purchase.reconciliation",
      explains: "computedTotal",
      raiseWarnings: true,
      statedChecks: ["paperwork_mismatch"],
    });

    const prices = page.sections.find(({ id }) => id === "prices");
    expect(prices?.empty).toEqual({
      keep: "create:price",
      offer: ["create:price"],
    });
    expect(prices?.body).toMatchObject({
      kind: "report",
      report: "product.prices",
      create: {
        entity: "price",
        intent: "capture",
        label: "Add price",
        seed: { productId: { from: "id" } },
      },
    });

    const products = page.sections.find(({ id }) => id === "products");
    expect(products?.when).toBeUndefined();
    expect(products?.body).toMatchObject({
      kind: "relation",
      createSeed: {
        sellerId: { from: "sellerId" },
        notes: { value: "seeded" },
      },
    });

    // Rejects unknown statedChecks and mismatched report whenEmpty create target.
    expect(() =>
      syntheticPage(
        [
          {
            kind: "report",
            id: "reconciliation",
            title: "Reconciliation",
            report: "purchase.reconciliation",
            statedChecks: ["nonexistent_check"],
          },
        ],
        { reports: ["purchase.reconciliation"] },
      ),
    ).toThrow(/does not declare/u);

    expect(() =>
      syntheticPage(
        [
          {
            kind: "report",
            id: "prices",
            title: "Prices",
            report: "product.prices",
            whenEmpty: "create:price",
          },
        ],
        { reports: ["product.prices"] },
      ),
    ).toThrow(/declares no create action/u);

    expect(() =>
      syntheticPage(
        [
          {
            kind: "report",
            id: "prices",
            title: "Prices",
            report: "product.prices",
            whenEmpty: "create:product",
            create: {
              entity: "price",
              seed: { productId: { from: "id" } },
            },
          },
        ],
        { reports: ["product.prices"] },
      ),
    ).toThrow(/adds price/u);
  });
});
