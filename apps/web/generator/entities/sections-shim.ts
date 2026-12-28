/**
 * SECTIONS-SHIM: reads an old `detail.sections` + `detail.summary` declaration
 * as new sections, so unmigrated entities resolve to a record page like every
 * other. Branch only. Delete this file and every `SECTIONS-SHIM` marker when
 * the last entity declares `presentation.sections`.
 */
import type {
  CompiledSection,
  EntityPresentation,
} from "@cubby/schemas/entity-definitions/presentation-types";
import type { DeclaredSection } from "@cubby/schemas/entity-definitions/sections";
import { reportSlot } from "@cubby/schemas/entity-report-slots";
import {
  PAGE_LIMITS,
  PAGE_SURFACES,
  RESERVED_SECTION_IDS,
  type FigureOutputKey,
  type OutputKey,
  type PageSurface,
} from "@cubby/schemas/record-page";
import type { CompiledEntity } from "./declaration-types.ts";

type OldDetail = EntityPresentation["detail"];
type OldSection = OldDetail["sections"][number];

const surfacesOf = (item: {
  surfaces?: readonly ("web" | "native")[];
}): PageSurface[] | undefined =>
  item.surfaces?.flatMap((surface): PageSurface[] =>
    surface === "web" ? ["page", "inspector"] : ["native"],
  );

/** An old page that never names its emoji field gets a small Identity section. */
export const oldSectionsWithIdentity = (
  sections: readonly OldSection[],
  emojiField: string | null,
): OldSection[] =>
  emojiField === null ||
  sections.some(
    (section) =>
      section.kind === "fields" && section.fields.includes(emojiField),
  )
    ? [...sections]
    : [
        ...sections,
        {
          kind: "fields",
          id: "record-identity",
          title: "Identity",
          group: "card",
          fields: [emojiField],
        },
      ];

/**
 * Old pages state facts twice. The shim keeps the first owner of each: header,
 * then the first three figures, then sections in order. What it drops here is
 * what a migrated declaration must decide for itself.
 */
export const sectionsFromOldDetail = (
  entity: string,
  detail: OldDetail,
  headerDraws: readonly OutputKey[],
): DeclaredSection[] => {
  const owned = new Map<PageSurface, Set<OutputKey>>(
    PAGE_SURFACES.map((surface) => [surface, new Set(headerDraws)]),
  );
  const take = (output: OutputKey, surfaces?: readonly PageSurface[]) => {
    const on = surfaces ?? PAGE_SURFACES;
    if (on.some((surface) => owned.get(surface)?.has(output))) return false;
    for (const surface of on) owned.get(surface)?.add(output);
    return true;
  };
  const slotReport = (section: OldSection) => {
    const parsed = reportSlot.safeParse(`${entity}.${section.id}`);
    return section.kind === "slot" && parsed.success ? parsed.data : null;
  };
  const base = (item: {
    id: string;
    title: string;
    surfaces?: OldSection["surfaces"];
  }) => ({
    id: item.id,
    title: item.title,
    surfaces: surfacesOf(item),
  });

  const reservedIds = new Set<string>(RESERVED_SECTION_IDS);
  const safeId = (id: string, fallback = `record-${id}`) =>
    reservedIds.has(id) ? fallback : id;

  const figures: Extract<DeclaredSection, { kind: "figures" }>["figures"] = [];
  const rest: DeclaredSection[] = [];
  const ids = new Set(detail.sections.map(({ id }) => safeId(id)));
  for (const slot of detail.summary) {
    const surfaces = surfacesOf(slot);
    const show: FigureOutputKey =
      slot.kind === "fields"
        ? `field:${slot.fields[0]!}`
        : slot.kind === "report"
          ? `report:${slot.slot}`
          : slot.kind === "chart"
            ? `chart:${slot.viewKey}`
            : slot.viewKey.startsWith("relation:")
              ? `relation:${slot.viewKey.slice("relation:".length)}`
              : `records:${slot.viewKey}`;
    const jump = detail.sections.find((section) =>
      slot.kind === "report"
        ? slotReport(section) === slot.slot
        : section.kind === "relation" &&
          show === `relation:${section.relation}`,
    )?.id;
    const safeJump = jump === undefined ? undefined : safeId(jump);
    // A web-only or native-only cell stays its own section: one figures
    // section has one set of surfaces.
    if (figures.length < PAGE_LIMITS.figures && surfaces === undefined) {
      if (safeJump === undefined && !take(show)) continue;
      figures.push({ title: slot.title, show, jump: safeJump });
      continue;
    }
    if (
      safeJump !== undefined ||
      slot.kind === "records" ||
      slot.kind === "fields"
    )
      continue;
    if (!take(show, surfaces)) continue;
    const baseId = safeId(slot.id);
    const id = ids.has(baseId) ? `${baseId}-figure` : baseId;
    rest.push(
      slot.kind === "report"
        ? {
            kind: "report",
            ...base({ ...slot, id }),
            report: slot.slot,
            explains: null,
          }
        : { kind: "chart", ...base({ ...slot, id }), view: slot.viewKey },
    );
  }
  const facts = (keys: readonly string[], surfaces?: readonly PageSurface[]) =>
    keys.filter((key) => take(`field:${key}`, surfaces));

  const converted = (section: OldSection): DeclaredSection[] => {
    const surfaces = surfacesOf(section);
    const weight = section.id === detail.primarySection ? "answer" : undefined;
    switch (section.kind) {
      case "fields": {
        const fields = facts(section.fields, surfaces);
        return fields.length === 0
          ? []
          : [
              {
                kind: "facts",
                ...base(section),
                // Avoid reserved section ids in shimmed old declarations.
                id:
                  section.id === "details"
                    ? "record-facts"
                    : safeId(section.id),
                weight,
                fields,
              },
            ];
      }
      case "relation": {
        const { group: _group, ...relation } = section;
        return [
          {
            ...relation,
            id: safeId(relation.id),
            surfaces,
            weight,
            contextFields: facts(section.contextFields, surfaces),
          },
        ];
      }
      case "timeline":
        return [
          {
            kind: "timeline",
            ...base({ ...section, id: safeId(section.id) }),
            weight,
            mode: section.mode,
          },
        ];
      case "slot": {
        const report = slotReport(section);
        return [
          {
            kind: "custom",
            ...base({
              ...section,
              id: safeId(section.id),
              title: section.title ?? "Details",
            }),
            weight,
            draws: [report ? `report:${report}` : `view:${section.id}`],
            reads: [],
            workflow: false,
            explains: section.explanationField,
          },
        ];
      }
    }
  };
  return [
    ...(figures.length > 0
      ? [
          {
            kind: "figures" as const,
            id: ids.has("figures") ? "key-figures" : "figures",
            title: "Key figures",
            figures,
          },
        ]
      : []),
    ...detail.sections.flatMap(converted),
    ...rest,
  ];
};

/** An old count over a table the generator added later becomes that table's digest. */
export const linkOldFigures = (
  sections: readonly CompiledSection[],
): CompiledSection[] =>
  sections.map((section) =>
    section.kind === "figures"
      ? {
          ...section,
          figures: section.figures.map((figure) => ({
            ...figure,
            jump:
              figure.jump ??
              sections.find(
                (table) =>
                  table.kind === "relation" &&
                  figure.show === `relation:${table.relation}`,
              )?.id,
          })),
        }
      : section,
  );

/**
 * The old `detail.sections`, with derived tables and relation plans, for the
 * renderers that have not moved to `page` yet.
 */
export const oldDetailSections = (
  entity: CompiledEntity,
): CompiledEntity["inspector"]["detail"]["sections"] => {
  const { pageSections, detail } = entity.inspector;
  if (detail.sections.length === 0) return [];
  const relations = pageSections.flatMap((section) =>
    section.kind === "relation" ? [section] : [],
  );
  return [
    ...detail.sections.map((section) =>
      section.kind === "relation"
        ? {
            ...section,
            plan: relations.find(({ id }) => id === section.id)?.plan,
          }
        : section,
    ),
    ...relations
      .filter((section) => section.derived)
      .map((section) => ({
        kind: section.kind,
        contextFields: section.contextFields,
        id: section.id,
        title: section.title,
        group: "card" as const,
        relation: section.relation,
        filter: section.filter,
        columns: section.columns,
        prefill: section.prefill,
        sort: section.sort,
        limit: section.limit,
        groupBy: section.groupBy,
        empty: section.empty,
        derived: true,
        plan: section.plan,
      })),
  ];
};
