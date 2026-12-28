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

describe("resolveRecordPage refuses", () => {
  it.each<[string, () => unknown, RegExp]>([
    [
      "a second owner",
      () =>
        syntheticPage([facts("about", ["notes"]), facts("extra", ["notes"])]),
      /productCategory\.presentation\.sections: section "about" and section "extra" both draw field:notes on the record page/u,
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
      () => syntheticPage([], { reports: ["vendor.email-summary"] }),
      /no section draws report:vendor\.email-summary/u,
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
    [
      "a generic section's id",
      () => syntheticPage([facts("details", ["notes"])]),
      /reserved section id/u,
    ],
    [
      "reserved navigation, machinery and alias section ids",
      () => syntheticPage([facts("overview", ["notes"])]),
      /reserved section id/u,
    ],
    [
      "all as a section id",
      () => syntheticPage([facts("all", ["notes"])]),
      /reserved section id/u,
    ],
    [
      "machinery section id provenance",
      () => syntheticPage([facts("provenance", ["notes"])]),
      /reserved section id/u,
    ],
    [
      "machinery section id operator",
      () => syntheticPage([facts("operator", ["notes"])]),
      /reserved section id/u,
    ],
    [
      "retained alias images",
      () => syntheticPage([facts("images", ["notes"])]),
      /reserved section id/u,
    ],
    [
      "retained alias relations",
      () => syntheticPage([facts("relations", ["notes"])]),
      /reserved section id/u,
    ],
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
  ])("%s", (_name, resolve, message) => {
    expect(resolve).toThrow(message);
  });
});

describe("resolveRecordPage", () => {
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

  it("keeps Connected for links no single relation reaches", () => {
    // Every direct relation has a table, so only a view through them is left.
    const relations = ["seller", "parent", "brand", "children", "products"];
    const shown = (indirectViews: string[]) =>
      syntheticPage(
        relations.map((relation) => ({
          kind: "custom" as const,
          id: relation,
          title: relation,
          draws: [`relation:${relation}` as const],
        })),
        { indirectViews },
      );
    expect(shown([]).sections.map(({ id }) => id)).not.toContain("connected");
    const kept = shown(["vendors"]);
    const connected = kept.sections.find(({ id }) => id === "connected");
    expect(connected?.draws).toEqual(["records:vendors"]);
    if (!connected) throw new Error("Connected is missing");
    expect(sectionShows(kept, connected, "page")).toEqual(["records:vendors"]);
  });

  it("keeps an indirect view in Connected on surfaces without a dedicated owner", () => {
    const relations = ["seller", "parent", "brand", "children", "products"];
    const page = syntheticPage(
      [
        ...relations.map((relation) => ({
          kind: "custom" as const,
          id: relation,
          title: relation,
          draws: [`relation:${relation}` as const],
        })),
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
describe("a migrated declaration", () => {
  const migrated = async (sections: readonly object[]) => {
    const {
      sections: _sections,
      summary: _summary,
      ...detail
    } = vendorAccount.presentation.detail;
    const { declarations } = await loadEntityDeclarationBundle();
    return compileEntityDeclarations(
      declarations.map((declaration) =>
        declaration.key === "vendorAccount"
          ? {
              ...vendorAccount,
              presentation: { ...vendorAccount.presentation, detail, sections },
            }
          : declaration,
      ),
    ).find(({ key }) => key === "vendorAccount")?.inspector;
  };
  const mail = {
    kind: "report",
    id: "mail",
    title: "Mail",
    report: "vendorAccount.email-summary",
  };
  const about = {
    kind: "facts",
    id: "about",
    title: "About",
    fields: "stored-updates",
  };

  it("compiles without the shim and keeps its derived tables", async () => {
    const inspector = await migrated([mail, about]);
    expect(inspector?.detail.sections).toEqual([]);
    expect(
      inspector?.page?.sections.flatMap(({ body }) =>
        body.kind === "relation" && body.derived ? [body.relation] : [],
      ),
    ).toEqual(["purchases", "emails", "runs"]);
  });

  it("names the entity when two sections own a field or a report has none", async () => {
    await expect(
      migrated([
        mail,
        { ...about, fields: ["lastRunAt"] },
        { ...about, id: "names", fields: ["lastRunAt"] },
      ]),
    ).rejects.toThrow(
      /vendorAccount\.presentation\.sections: section "about" and section "names" both draw field:lastRunAt/u,
    );
    await expect(migrated([about])).rejects.toThrow(
      /vendorAccount\.presentation\.sections: no section draws report:vendorAccount\.email-summary/u,
    );
  });
});
