import type {
  DeclaredRelationSection,
  DeclaredSection,
} from "@cubby/schemas/entity-definitions/sections";
import type { CompiledSection } from "@cubby/schemas/entity-definitions/presentation-types";
import {
  isFigureOutputKey,
  PAGE_HEADER,
  PAGE_LIMITS,
  PAGE_SURFACES,
  RESERVED_SECTION_IDS,
  type GenericSectionId,
  type OutputKey,
  type PageRemainder,
  type PageSurface,
  type ResolvedFigure,
  type ResolvedRecordPage,
  type ResolvedSection,
  type SectionBody,
  type SectionWeight,
} from "@cubby/schemas/record-page";
import { EntityDeclarationError } from "./source.ts";

/**
 * Gives every output on a record page one owner, once, before any client is
 * emitted. Pure: `compile.ts` gathers the facts, so a fixture can hand in a
 * page without a whole entity.
 */
export interface RecordPageFacts {
  entity: string;
  sections: readonly CompiledSection[];
  sameOutput: readonly (readonly OutputKey[])[];
  /** What the title, state, breadcrumb and lines already show. */
  headerDraws: readonly OutputKey[];
  actions: readonly string[];
  /** Fields Details may show, in model order. */
  detailFields: readonly string[];
  /** Every field a section may name. */
  readableFields: ReadonlySet<string>;
  relations: readonly {
    key: string;
    label: string;
    target: string;
    cardinality: "one" | "many";
    /** The generic Connected section can list it. */
    connectable: boolean;
    /** The record field holding this `one` relation, which links to it. */
    field: string | null;
  }[];
  /** Connection views no single relation reaches: the vendors behind a category's products. */
  indirectViews?: readonly string[];
  /** The entity's own report slots (`<entity>.<slot>`), without the operator view. */
  reports: readonly string[];
  /** Stored editable fields shown in detail, for `fields: "stored-updates"`. */
  storedUpdates: readonly string[];
  /** `gallery`: a main-column section. `strip`: four in the side column. */
  photos: "gallery" | "strip" | null;
  checks: readonly {
    id: string;
    placement: { field: string } | { section: string } | null;
  }[];
  /**
   * SECTIONS-SHIM: false for an old declaration, which may leave a report
   * undrawn or a check in Quality. Delete with the shim; always strict.
   */
  strict: boolean;
}

const SURFACE_NAMES: Record<PageSurface, string> = {
  page: "record page",
  inspector: "inspector",
  native: "native page",
};

const GENERIC: readonly {
  id: GenericSectionId;
  title: string;
  weight: SectionWeight;
  tab?: true;
}[] = [
  { id: "details", title: "Details", weight: "reference" },
  { id: "connected", title: "Connected", weight: "reference" },
  { id: "photos", title: "Photos", weight: "content" },
  { id: "documents", title: "Documents", weight: "content" },
  { id: "activity", title: "Activity", weight: "evidence", tab: true },
];

const quoted = (id: string) =>
  id === PAGE_HEADER ? "the page header" : `section "${id}"`;

const outputsOf = (section: DeclaredSection): OutputKey[] => {
  switch (section.kind) {
    case "figures":
      return section.figures.map((figure) => figure.show);
    case "facts":
      return section.fields === "stored-updates"
        ? []
        : section.fields.map((key) => `field:${key}` as const);
    case "relation":
      return [
        `relation:${section.relation}`,
        ...section.contextFields.map((key) => `field:${key}` as const),
      ];
    case "report":
      return [`report:${section.report}`];
    case "chart":
      return [`chart:${section.view}`];
    case "timeline":
      return ["timeline"];
    case "custom":
      return [...section.draws];
  }
};

/** The relations a declared section already draws, so no table is derived for them. */
export const drawnRelations = (
  sections: readonly DeclaredSection[],
  sameOutput: RecordPageFacts["sameOutput"],
): ReadonlySet<string> => {
  const drawn = new Set<OutputKey>(
    sections.flatMap((section) =>
      // A figure is a count, not the table behind it.
      section.kind === "figures" ? [] : outputsOf(section),
    ),
  );
  for (const group of sameOutput)
    if (group.some((output) => drawn.has(output)))
      for (const output of group) drawn.add(output);
  return new Set(
    [...drawn].flatMap((output) =>
      output.startsWith("relation:") ? [output.slice("relation:".length)] : [],
    ),
  );
};

const surfacesOf = (section: DeclaredSection): readonly PageSurface[] =>
  section.surfaces ?? PAGE_SURFACES;

const defaultLimit = (
  section: DeclaredSection,
  weight: SectionWeight,
): number | null => {
  if ("rows" in section && section.rows !== undefined) return section.rows;
  switch (section.kind) {
    case "relation":
    case "report":
    case "timeline":
      return PAGE_LIMITS.rows;
    case "custom":
      return section.workflow || weight === "answer" ? null : PAGE_LIMITS.lines;
    default:
      return null;
  }
};

export const resolveRecordPage = (
  facts: RecordPageFacts,
): ResolvedRecordPage => {
  const { entity } = facts;
  const fail = (message: string): never => {
    throw new EntityDeclarationError(
      `${entity}.presentation.sections: ${message}`,
    );
  };

  // --- names -------------------------------------------------------------
  const byId = new Map<string, CompiledSection>();
  const genericIds = new Set<string>(GENERIC.map(({ id }) => id));
  const reservedIds = new Set<string>(RESERVED_SECTION_IDS);
  for (const section of facts.sections) {
    if (reservedIds.has(section.id))
      fail(
        `section "${section.id}" uses a reserved section id. Rename it, or draw that output from a section with its own id.`,
      );
    if (byId.has(section.id))
      fail(`two sections use the id "${section.id}". Rename one.`);
    byId.set(section.id, section);
  }
  const relations = new Map(facts.relations.map((entry) => [entry.key, entry]));
  const checkOutput = (output: OutputKey, where: string) => {
    if (output.startsWith("field:")) {
      const key = output.slice("field:".length);
      if (!facts.readableFields.has(key))
        fail(`${where} names field ${key}, which is not a readable field.`);
    } else if (output.startsWith("relation:")) {
      const key = output.slice("relation:".length);
      if (!relations.has(key))
        fail(
          `${where} names relation ${key}, which ${entity} does not declare.`,
        );
    }
  };

  // --- outputs that are one fact under several names ------------------------
  const canonical = new Map<OutputKey, OutputKey>();
  for (const group of facts.sameOutput)
    for (const output of group) {
      checkOutput(output, "sameOutput");
      if (canonical.has(output))
        fail(`sameOutput lists ${output} in two groups. Merge them.`);
      canonical.set(output, group[0]!);
    }
  const canon = (output: OutputKey) => canonical.get(output) ?? output;
  const alias = (output: OutputKey) =>
    canon(output) === output
      ? output
      : `${output} (same output as ${canon(output)})`;

  // --- one owner per output and surface --------------------------------------
  const owners = Object.fromEntries(
    PAGE_SURFACES.map((surface) => [surface, new Map<OutputKey, string>()]),
  ) as Record<PageSurface, Map<OutputKey, string>>;
  const claim = (id: string, output: OutputKey, surface: PageSurface) => {
    const key = canon(output);
    const owner = owners[surface].get(key);
    if (owner === id)
      fail(
        `${quoted(id)} draws ${alias(output)} more than once on the ${SURFACE_NAMES[surface]}.`,
      );
    if (owner !== undefined)
      fail(
        `${quoted(owner)} and ${quoted(id)} both draw ${alias(output)} on the ${SURFACE_NAMES[surface]}. Keep one, list it in the other's \`reads\`, or make a figure a digest with \`jump\`.`,
      );
    owners[surface].set(key, id);
  };
  for (const surface of PAGE_SURFACES)
    for (const output of facts.headerDraws) claim(PAGE_HEADER, output, surface);

  const draws = new Map<string, Set<OutputKey>>();
  const own = (section: CompiledSection, output: OutputKey) => {
    checkOutput(output, quoted(section.id));
    for (const surface of surfacesOf(section))
      claim(section.id, output, surface);
    const set = draws.get(section.id) ?? new Set<OutputKey>();
    draws.set(section.id, set.add(output));
  };
  for (const section of facts.sections)
    if (section.kind !== "figures")
      for (const output of outputsOf(section)) own(section, output);

  // Figures come second: one is a digest wherever its `jump` section is a real
  // non-figure detail owner of the same output, and an ordinary owner elsewhere.
  const figureCounts = Object.fromEntries(
    PAGE_SURFACES.map((surface) => [surface, 0]),
  ) as Record<PageSurface, number>;
  const figureOutputs = Object.fromEntries(
    PAGE_SURFACES.map((surface) => [surface, new Map<OutputKey, string>()]),
  ) as Record<PageSurface, Map<OutputKey, string>>;
  for (const section of facts.sections) {
    if (section.kind !== "figures") continue;
    const raw = section as {
      weight?: SectionWeight;
      tab?: string;
      fold?: string;
    };
    if (
      (raw.weight !== undefined && raw.weight !== "reference") ||
      raw.tab === "always" ||
      raw.fold === "folded"
    )
      fail(
        `${quoted(section.id)} must stay open in the side column (weight "reference" with no tab or fold).`,
      );
    for (const surface of surfacesOf(section)) {
      figureCounts[surface] += section.figures.length;
      if (figureCounts[surface] > PAGE_LIMITS.figures)
        fail(
          `page can show at most ${PAGE_LIMITS.figures} figures on the ${SURFACE_NAMES[surface]} (got ${figureCounts[surface]}).`,
        );
    }
    const seenInSection = new Set<OutputKey>();
    for (const figure of section.figures) {
      if (!isFigureOutputKey(figure.show))
        fail(
          `figure "${figure.title}" in ${quoted(section.id)} cannot show ${String(figure.show)}; figures only render field:, relation:, records:, chart: or report:.`,
        );
      checkOutput(figure.show, quoted(section.id));
      const canonicalOutput = canon(figure.show);
      if (seenInSection.has(canonicalOutput))
        fail(
          `${quoted(section.id)} draws ${alias(figure.show)} more than once.`,
        );
      seenInSection.add(canonicalOutput);
      const detail = figure.jump === undefined ? null : byId.get(figure.jump);
      if (detail === undefined && !genericIds.has(figure.jump ?? ""))
        fail(
          `figure "${figure.title}" in ${quoted(section.id)} jumps to "${figure.jump}", which is not a section.`,
        );
      if (detail?.kind === "figures")
        fail(
          `figure "${figure.title}" in ${quoted(section.id)} jumps to "${figure.jump}", which must be a non-figure detail section.`,
        );
      for (const surface of surfacesOf(section)) {
        const prior = figureOutputs[surface].get(canonicalOutput);
        if (prior !== undefined)
          fail(
            `${quoted(prior)} and ${quoted(section.id)} both show figure ${alias(figure.show)} on the ${SURFACE_NAMES[surface]}.`,
          );
        figureOutputs[surface].set(canonicalOutput, section.id);
      }
      const owned = surfacesOf(section).filter((surface) => {
        if (detail == null) return true;
        return owners[surface].get(canonicalOutput) !== detail.id;
      });
      for (const surface of owned) claim(section.id, figure.show, surface);
      if (owned.length > 0)
        draws.set(
          section.id,
          (draws.get(section.id) ?? new Set<OutputKey>()).add(figure.show),
        );
    }
  }

  // `stored-updates` takes what is left, on every surface it appears on.
  const factFields = new Map<string, readonly string[]>();
  for (const section of facts.sections) {
    if (section.kind !== "facts") continue;
    let fields: readonly string[];
    if (section.fields === "stored-updates") {
      const taken: string[] = [];
      for (const key of facts.detailFields) {
        if (!facts.storedUpdates.includes(key)) continue;
        const output = `field:${key}` as const;
        if (
          surfacesOf(section).every(
            (surface) => !owners[surface].has(canon(output)),
          )
        ) {
          own(section, output);
          taken.push(key);
        }
      }
      fields = taken;
    } else {
      fields = section.fields;
    }
    if (fields.length === 0)
      fail(
        `${quoted(section.id)} has no field left: other sections own every stored editable field. Delete it.`,
      );
    factFields.set(section.id, fields);
  }

  // --- the remainder (resolved per surface including fallback owners) ---------
  const isOwned = (output: OutputKey, surface: PageSurface) =>
    owners[surface].has(canon(output));
  const remainderOn = (surface: PageSurface): PageRemainder => {
    const fields: string[] = [];
    for (const key of facts.detailFields) {
      const output = `field:${key}` as const;
      if (isOwned(output, surface)) continue;
      owners[surface].set(canon(output), "details");
      fields.push(key);
    }
    const relations: string[] = [];
    for (const relation of facts.relations) {
      if (!relation.connectable) continue;
      const output = `relation:${relation.key}` as const;
      if (isOwned(output, surface)) continue;
      // A drawn reference field (including Details) already links to its one record.
      if (
        relation.field !== null &&
        isOwned(`field:${relation.field}`, surface)
      )
        continue;
      owners[surface].set(canon(output), "connected");
      relations.push(relation.key);
    }
    const indirect: OutputKey[] = [];
    for (const view of facts.indirectViews ?? []) {
      const output = `records:${view}` as const;
      if (isOwned(output, surface)) continue;
      owners[surface].set(canon(output), "connected");
      indirect.push(output);
    }
    return { fields, relations, indirect };
  };
  const remainder: ResolvedRecordPage["remainder"] = {
    page: remainderOn("page"),
    inspector: remainderOn("inspector"),
    native: remainderOn("native"),
  };

  // --- sections -----------------------------------------------------------------
  const resolvedFigure = (
    figure: Extract<DeclaredSection, { kind: "figures" }>["figures"][number],
    sectionId: string,
  ): ResolvedFigure => {
    let qualifier: string | null = null;
    if (figure.including !== undefined) {
      const relation = relations.get(figure.including);
      if (relation?.target !== entity || relation.cardinality !== "many")
        return fail(
          `figure "${figure.title}" in ${quoted(sectionId)} counts ${figure.including}, which is not a many relation from ${entity} to itself.`,
        );
      qualifier = `including ${relation.label.toLowerCase()}`;
    }
    return {
      title: figure.title,
      output: figure.show,
      qualifier,
      jump: figure.jump ?? null,
    };
  };
  const bodyOf = (section: CompiledSection): SectionBody => {
    switch (section.kind) {
      case "figures":
        return {
          kind: "figures",
          figures: section.figures.map((figure) =>
            resolvedFigure(figure, section.id),
          ),
        };
      case "facts":
        return { kind: "facts", fields: factFields.get(section.id) ?? [] };
      case "relation":
        return relationBody(section, () =>
          fail(`${quoted(section.id)} has no compiled relation plan.`),
        );
      case "report":
        return {
          kind: "report",
          report: section.report,
          explains: section.explains,
        };
      case "chart":
        return { kind: "chart", view: section.view };
      case "timeline":
        return { kind: "timeline", mode: section.mode };
      case "custom":
        return {
          kind: "custom",
          workflow: section.workflow,
          explains: section.explains,
        };
    }
  };
  // Filling in a blank fact and adding the first photo are edits of the record.
  const editable = (fields: readonly string[]) =>
    facts.actions.includes("edit") &&
    fields.some((key) => facts.storedUpdates.includes(key))
      ? ["edit"]
      : [];
  const offers = (body: SectionBody): readonly string[] => {
    switch (body.kind) {
      case "relation":
        return tableActions(body.plan);
      case "facts":
        return editable(body.fields);
      case "details":
        return editable(
          PAGE_SURFACES.flatMap((surface) => remainder[surface].fields),
        );
      case "photos":
        return facts.photos === "gallery" && facts.actions.includes("edit")
          ? ["edit"]
          : [];
      default:
        return [];
    }
  };
  const declared = facts.sections.map((section): ResolvedSection => {
    const weight =
      section.weight ??
      (section.kind === "figures" || section.kind === "facts"
        ? "reference"
        : "content");
    const body = bodyOf(section);
    const reads = section.kind === "custom" ? section.reads : [];
    for (const output of reads) checkOutput(output, quoted(section.id));
    return {
      id: section.id,
      title: section.title,
      body,
      draws: [...(draws.get(section.id) ?? [])],
      reads,
      surfaces: surfacesOf(section),
      weight,
      folded:
        (("fold" in section ? section.fold : undefined) ??
          (weight === "evidence" ? "folded" : "open")) === "folded",
      tab: "tab" in section && section.tab === "always",
      limit: defaultLimit(section, weight),
      empty: {
        keep: section.whenEmpty ?? null,
        offer: offers(body),
      },
    };
  });
  const unowned = (output: OutputKey) =>
    PAGE_SURFACES.filter((surface) => !isOwned(output, surface));
  const generic = GENERIC.flatMap((entry): ResolvedSection[] => {
    const strip = entry.id === "photos" && facts.photos === "strip";
    const surfaces: readonly PageSurface[] = (() => {
      switch (entry.id) {
        case "details":
          return PAGE_SURFACES.filter(
            (surface) => remainder[surface].fields.length > 0,
          );
        case "connected":
          return PAGE_SURFACES.filter(
            (surface) =>
              (remainder[surface].indirect?.length ?? 0) > 0 ||
              remainder[surface].relations.length > 0,
          );
        case "photos":
          return facts.photos === null ? [] : unowned("photos");
        case "documents":
          return unowned("documents");
        case "activity":
          return PAGE_SURFACES;
      }
    })();
    if (surfaces.length === 0) return [];
    if (
      entry.id === "photos" ||
      entry.id === "documents" ||
      entry.id === "activity"
    ) {
      for (const surface of surfaces) {
        if (!owners[surface].has(canon(entry.id)))
          owners[surface].set(canon(entry.id), entry.id);
      }
    }
    const output: OutputKey[] = (() => {
      if (entry.id === "details") return [];
      if (entry.id === "connected")
        return [
          ...new Set(
            surfaces.flatMap((surface) => remainder[surface].indirect ?? []),
          ),
        ];
      return [entry.id];
    })();
    return [
      {
        id: entry.id,
        title: entry.title,
        body: { kind: entry.id },
        draws: output,
        reads: [],
        surfaces,
        weight: strip ? "reference" : entry.weight,
        folded: false,
        tab: entry.tab ?? false,
        limit:
          entry.id === "photos"
            ? strip
              ? PAGE_LIMITS.photoStrip
              : PAGE_LIMITS.photos
            : entry.id === "documents"
              ? PAGE_LIMITS.rows
              : null,
        empty: { keep: null, offer: offers({ kind: entry.id }) },
      },
    ];
  });
  const sections = [...declared, ...generic];

  // --- nothing left without a home ----------------------------------------------
  if (facts.strict)
    for (const report of facts.reports)
      if (
        PAGE_SURFACES.every(
          (surface) => !isOwned(`report:${report}` as OutputKey, surface),
        )
      )
        fail(
          `no section draws report:${report}. Give it an owner, add it to \`sameOutput\`, or delete the report.`,
        );

  const destination = (
    check: RecordPageFacts["checks"][number],
    surface: PageSurface,
  ): string | null => {
    const { placement } = check;
    if (placement === null) return null;
    const holder = (output: OutputKey, generic: GenericSectionId) =>
      owners[surface].get(canon(output)) ??
      (sections.some(
        (section) =>
          section.id === generic && section.surfaces.includes(surface),
      )
        ? generic
        : null);
    if ("field" in placement) {
      const output = `field:${placement.field}` as const;
      return (
        owners[surface].get(canon(output)) ??
        (remainder[surface].fields.includes(placement.field) ? "details" : null)
      );
    }
    // Quality names the two media outputs, whichever section holds them.
    if (placement.section === "images") return holder("photos", "photos");
    if (placement.section === "documents")
      return holder("documents", "documents");
    return sections.some(
      (section) =>
        section.id === placement.section && section.surfaces.includes(surface),
    )
      ? placement.section
      : null;
  };
  const quality = Object.fromEntries(
    facts.checks.map((check) => {
      const place = {
        page: destination(check, "page"),
        inspector: destination(check, "inspector"),
        native: destination(check, "native"),
      };
      if (facts.strict && place.page === null) {
        const { placement } = check;
        fail(
          placement === null
            ? `quality rule ${check.id} has no placement. Name the field or section that shows its evidence.`
            : "field" in placement
              ? `quality rule ${check.id} points at field ${placement.field}, which no section on the record page draws.`
              : `quality rule ${check.id} points at section "${placement.section}", which is not on the record page.`,
        );
      }
      return [check.id, place];
    }),
  );

  return {
    header: { draws: [...facts.headerDraws] },
    actions: [...facts.actions],
    sections,
    remainder,
    quality,
  };
};

/** Adding the first record, and counting descendants, still work at zero. */
const tableActions = (
  plan: NonNullable<CompiledSection["plan"]>,
): readonly string[] => [
  ...(plan.seed === null ? [] : [`create:${plan.target}`]),
  ...(plan.subtree === null ? [] : ["include-descendants"]),
];

const relationBody = (
  section: DeclaredRelationSection & Pick<CompiledSection, "plan">,
  missingPlan: () => never,
): SectionBody => ({
  kind: "relation",
  relation: section.relation,
  contextFields: section.contextFields,
  createLabel: section.createLabel,
  filter: section.filter,
  columns: section.columns,
  prefill: section.prefill,
  sort: section.sort,
  limit: section.limit,
  groupBy: section.groupBy,
  empty: section.empty,
  derived: section.derived,
  plan: section.plan ?? missingPlan(),
});
