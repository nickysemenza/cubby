import type { EntityDeclarationMetadata as Declaration } from "@cubby/schemas/entity-definitions/definition";
import { storedReference } from "@cubby/schemas/entity-definitions/field-policy";
import {
  type CompiledEntity,
  EntityDeclarationError,
} from "./declaration-types.ts";
import { isReservedSectionId } from "@cubby/schemas/record-page";
import { drawnRelations } from "./record-page.ts";
import {
  hasBrowserListPage,
  feedsRelationTables,
} from "./list-capabilities.ts";

/**
 * Relationship coverage is opt-out. Two passes close the gaps a hand-kept
 * roster drifts into (a Task page that never listed its Plantings although
 * `Planting.taskId` points at it):
 *
 * - `deriveInverseRelations` (parsed declarations, before compile): every
 *   single-FK `one` relation gets a `many` inverse on its target unless the
 *   target already declares one over the same path or the relation says
 *   `inverseOmit`. A `many` relation over a single incoming FK also gets a
 *   stored id back-filter on its target when none references the source.
 * - `deriveRelationSections` (compiled entities): every `many` relation on a
 *   generic detail page renders a relation section unless one is declared or
 *   `detail.omitRelations` names it with a reason.
 */

type Relation = Declaration["relations"][number];
type Step = NonNullable<Relation["inverse"]>["steps"][number];

const samePath = (left: readonly Step[], right: readonly Step[]) =>
  left.length === right.length &&
  left.every(
    (step, index) =>
      step.edge === right[index]?.edge &&
      step.direction === right[index]?.direction,
  );

const kebab = (value: string) =>
  value
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replace(/[^a-zA-Z0-9]+/gu, "-")
    .toLowerCase();

/** The FK column of a one-step local path, or null for anything longer. */
const singleEdgeColumn = (
  relation: Pick<Relation, "provenance">,
  direction: Step["direction"],
): string | null => {
  if (relation.provenance.kind !== "local-path") return null;
  const { steps } = relation.provenance;
  const [step] = steps;
  if (steps.length !== 1 || step === undefined) return null;
  if (step.direction !== direction) return null;
  return step.edge.split(".")[1] ?? null;
};

type DeriveState = {
  views: Map<string, Declaration>;
  gaps: string[];
};

const addInverseRelations = ({ views, gaps }: DeriveState) => {
  for (const source of views.values()) {
    for (const relation of source.relations) {
      if (
        relation.cardinality !== "one" ||
        relation.provenance.kind !== "local-path"
      )
        continue;
      if (singleEdgeColumn(relation, "outgoing") === null) continue;
      const target = views.get(relation.target);
      const inverse = relation.inverse?.steps;
      if (inverse === undefined || target === undefined) continue;
      const covered = target.relations.some(
        (candidate) =>
          candidate.cardinality === "many" &&
          candidate.target === source.key &&
          candidate.provenance.kind === "local-path" &&
          samePath(candidate.provenance.steps, inverse),
      );
      if (covered || relation.inverseOmit !== undefined) continue;
      const plural = source.names.plural ?? source.names.singular;
      const key = kebab(plural);
      // Sentence case, like every declared section title ("Garden entries").
      const label = plural.charAt(0) + plural.slice(1).toLowerCase();
      if (target.relations.some((candidate) => candidate.key === key)) {
        gaps.push(
          `${source.key}.relations[${relation.key}] derives the inverse ${relation.target}.${key}, which already names another relation. Declare the inverse on ${relation.target} or set inverseOmit.`,
        );
        continue;
      }
      const derived: Relation = {
        key,
        label,
        target: source.key,
        cardinality: "many",
        provenance: { kind: "local-path", steps: inverse },
        inverse: {
          steps: relation.provenance.steps,
        },
        derived: true,
      };
      views.set(target.key, {
        ...target,
        relations: [...target.relations, derived],
      });
    }
  }
};

const addBackFilters = ({ views, gaps }: DeriveState) => {
  // Back-filters: a `many` relation over one incoming FK is scoped on its
  // target by that FK column, which #1248's stored id filters serve without
  // repository code.
  for (const owner of views.values()) {
    for (const relation of owner.relations) {
      if (relation.cardinality !== "many") continue;
      const column = singleEdgeColumn(relation, "incoming");
      const target = views.get(relation.target);
      if (column === null || target === undefined) continue;
      const descriptors = target.filters.descriptors;
      const stored = target.model?.storage.find(
        (entry) => entry.key === column,
      );
      const forColumn = descriptors.filter(
        (descriptor) =>
          descriptor.columnId === column ||
          descriptor.field === column ||
          (typeof descriptor.stored === "object" &&
            descriptor.stored !== null &&
            descriptor.stored.columns?.includes(column) === true),
      );
      if (
        forColumn.some(
          ({ kind, brandRef }) =>
            kind === "idMulti" && brandRef?.entity === owner.key,
        )
      )
        continue;
      if (forColumn.some(({ columnId }) => columnId === column)) {
        gaps.push(
          `${relation.target}.filters.${column} scopes ${owner.key}.${relation.key} but declares no brandRef ${owner.key}.`,
        );
        continue;
      }
      // Without a stored FK there is nothing to derive; the section pass
      // reports the gap if a table would need this filter.
      const field = target.model?.fields.find((entry) => entry.key === column);
      if (
        !stored ||
        !field ||
        storedReference(stored.reference, field) !== owner.key
      )
        continue;
      views.set(target.key, {
        ...target,
        filters: {
          ...target.filters,
          descriptors: [
            ...descriptors,
            {
              columnId: column,
              kind: "idMulti",
              placeholder: `Filter by ${owner.names.singular.toLowerCase()}...`,
              brandRef: { entity: owner.key },
              deriveSchema: true,
              stored: true,
            },
          ],
        },
      });
    }
  }
};

export const deriveInverseRelations = (
  declarations: readonly Declaration[],
): Declaration[] => {
  const state: DeriveState = { views: new Map(), gaps: [] };
  for (const declaration of declarations) {
    if (state.views.has(declaration.key))
      throw new EntityDeclarationError(
        `Duplicate entity key ${declaration.key}.`,
      );
    state.views.set(declaration.key, declaration);
  }
  addInverseRelations(state);
  addBackFilters(state);
  if (state.gaps.length > 0)
    throw new EntityDeclarationError(state.gaps.join("\n"));
  return [...state.views.values()];
};

type RelationSection = Extract<
  CompiledEntity["inspector"]["pageSections"][number],
  { kind: "relation" }
>;

const hasGenericDetail = (entity: CompiledEntity) =>
  entity.route !== null && entity.route.detail !== null;

const missingRelationTableReason = (
  target: CompiledEntity | undefined,
  targetKey: string,
): string =>
  target !== undefined && hasBrowserListPage(target)
    ? `${targetKey} has a list page, but its list cannot be used as an inline relation table.`
    : `${targetKey} has no list page to render as a table.`;

/**
 * The target descriptor that scopes `relation` to one source record: the
 * only id filter branded to the source, or — among several — the one over
 * the relation's own FK column. A filter another section on this page
 * already uses means that other relation, never this one. A self-relation
 * (a product's kits vs. its components) only matches by FK column: a lone
 * branded filter could as easily scope the opposite direction.
 */
const backFilter = (
  entity: CompiledEntity,
  relation: CompiledEntity["relations"][number],
  target: CompiledEntity,
  used: ReadonlySet<string>,
): { descriptor: string } | { gap: string } => {
  const candidates = target.filterDescriptors.filter(
    (descriptor) =>
      descriptor.kind === "idMulti" &&
      descriptor.brandRef?.entity === entity.key &&
      !used.has(descriptor.columnId),
  );
  const { provenance } = relation;
  // A derived relation names the filter that answers it (ADR 0011).
  if (provenance.kind === "derived") {
    const named = candidates.find(
      ({ columnId }) => columnId === provenance.filter,
    );
    return named
      ? { descriptor: named.columnId }
      : {
          gap: `${entity.key}.relations[${relation.key}] requires unused ${target.key} id filter ${provenance.filter} branded to ${entity.key}.`,
        };
  }
  const column = singleEdgeColumn(relation, "incoming");
  if (column !== null) {
    const byColumn = candidates.filter(
      (descriptor) =>
        descriptor.columnId === column ||
        descriptor.field === column ||
        descriptor.stored?.columns.includes(column) === true,
    );
    if (byColumn.length === 1) return { descriptor: byColumn[0]!.columnId };
  } else if (candidates.length === 1 && target.key !== entity.key) {
    return { descriptor: candidates[0]!.columnId };
  }
  const found =
    candidates.length === 0
      ? "no id filter on it references"
      : `${candidates.map(({ columnId }) => columnId).join(", ")} all reference`;
  return {
    gap: `${entity.key}.relations[${relation.key}] renders no detail table: ${found} ${entity.key} on ${target.key}. Declare a relation section naming the filter, or add it to presentation.detail.omitRelations with a reason.`,
  };
};

/**
 * A relation's `empty` copy belongs to its derived detail table: a `one`
 * relation has none, and a hand-declared section sets its own `empty`.
 */
const relationEmptyGaps = (
  entity: CompiledEntity,
  declared: ReadonlySet<string>,
): string[] =>
  entity.relations.flatMap((relation) => {
    if (relation.empty === undefined) return [];
    if (relation.cardinality !== "many")
      return [
        `${entity.key}.relations[${relation.key}].empty needs a many relation.`,
      ];
    if (declared.has(relation.key))
      return [
        `${entity.key}.relations[${relation.key}].empty targets a declared section — set its own \`empty\` instead.`,
      ];
    return [];
  });

export const deriveRelationSections = (
  entities: readonly CompiledEntity[],
): CompiledEntity[] => {
  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  const gaps: string[] = [];
  const derivedEntities = entities.map((entity) => {
    if (!hasGenericDetail(entity)) return entity;
    const { detail, pageSections, pageFacts } = entity.inspector;
    const declared = drawnRelations(pageSections, pageFacts.sameOutput);
    const sectionIds = new Set<string>(pageSections.map(({ id }) => id));
    const omitRelations = { ...detail.omitRelations };
    for (const key of Object.keys(detail.relationFilterOverrides)) {
      if (
        !entity.relations.some(
          (relation) => relation.key === key && relation.cardinality === "many",
        )
      )
        gaps.push(
          `${entity.key}.presentation.detail.relationFilterOverrides.${key} names no many relation.`,
        );
    }
    gaps.push(...relationEmptyGaps(entity, declared));
    for (const [key, reason] of Object.entries(omitRelations)) {
      const relation = entity.relations.find(
        (candidate) => candidate.key === key,
      );
      if (relation?.cardinality !== "many")
        gaps.push(
          `${entity.key}.presentation.detail.omitRelations.${key} names no many relation.`,
        );
      if (declared.has(key))
        gaps.push(
          `${entity.key}.presentation.detail.omitRelations.${key} also has a declared section (${reason}).`,
        );
    }
    const derived: RelationSection[] = [];
    for (const relation of entity.relations) {
      if (relation.cardinality !== "many") continue;
      if (declared.has(relation.key) || relation.key in omitRelations) continue;
      if (relation.provenance.kind === "query") {
        omitRelations[relation.key] =
          "The generic Connected records section owns this witnessed query relationship.";
        continue;
      }
      const target = byKey.get(relation.target);
      if (target === undefined || !feedsRelationTables(target)) {
        omitRelations[relation.key] = missingRelationTableReason(
          target,
          relation.target,
        );
        continue;
      }
      const id = kebab(relation.key);
      if (isReservedSectionId(id)) {
        gaps.push(
          `${entity.key} derives a section ${id} for relation ${relation.key}, which is a reserved section id. Declare the section with an id of its own.`,
        );
        continue;
      }
      if (sectionIds.has(id)) {
        gaps.push(
          `${entity.key} derives a section ${id} for relation ${relation.key}, but a section already uses that id.`,
        );
        continue;
      }
      const used = new Set(
        [...pageSections, ...derived].flatMap((section) =>
          section.kind === "relation" &&
          entity.relations.find(({ key }) => key === section.relation)
            ?.target === target.key
            ? [section.filter.descriptor]
            : [],
        ),
      );
      const filterOverride = detail.relationFilterOverrides[relation.key];
      const filter =
        filterOverride === undefined
          ? backFilter(entity, relation, target, used)
          : { descriptor: filterOverride.descriptor };
      if ("gap" in filter) {
        gaps.push(filter.gap);
        continue;
      }
      sectionIds.add(id);
      derived.push({
        kind: "relation",
        contextFields: [],
        id,
        title: relation.label,
        relation: relation.key,
        filter,
        columns: target.fieldModel.fields
          // A flat read key keeps the embedded table to scalar facts; the
          // path-read and renderer-built columns belong to the full list.
          .filter((field) => field.display.list && field.readKey !== null)
          .map((field) => field.display.columnId ?? field.key),
        prefill: filterOverride?.prefill ?? null,
        sort: null,
        limit: null,
        groupBy: null,
        empty: relation.empty ?? null,
        derived: true,
      });
    }
    return {
      ...entity,
      inspector: {
        ...entity.inspector,
        pageSections: [...pageSections, ...derived],
        detail: { ...detail, omitRelations },
      },
    };
  });
  if (gaps.length > 0) throw new EntityDeclarationError(gaps.join("\n"));
  return derivedEntities;
};
