import { relatedFilterPrefix } from "@cubby/schemas/compiler/entity-definitions/relationship-shape";
import { tsModule, tsReference } from "../../artifacts.ts";
import {
  EntityDeclarationError,
  type CompiledEntity,
  type EntityArtifacts,
} from "../declarations.ts";

export const compileRelatedViews = (entities: readonly CompiledEntity[]) => {
  const views = entities.flatMap((entity) =>
    entity.relations.flatMap((relation) => {
      const view = relation.view;
      if (view === undefined) return [];
      // The detail relation table already resolved the target filter that
      // scopes this relation to one source record.
      const section = entity.inspector.pageSections.find(
        (candidate) =>
          candidate.kind === "relation" && candidate.relation === relation.key,
      );
      const listFilter =
        section?.kind === "relation" ? section.filter.descriptor : undefined;
      return [
        {
          key: `${entity.key}.${view.key ?? relation.key}`,
          source: entity.key,
          relationship: relation.key,
          target: relation.target,
          label: relation.label,
          defaultVisible: view.defaultVisible ?? false,
          order: view.order ?? "alphabetical",
          ...(view.columnGroup === undefined
            ? {}
            : { columnGroup: view.columnGroup }),
          ...(view.filterPrefix === undefined
            ? {}
            : { filterPrefix: view.filterPrefix }),
          ...(view.inverseKey === undefined
            ? {}
            : { inverseKey: view.inverseKey }),
          ...(listFilter === undefined ? {} : { listFilter }),
          filter: view.filter !== false,
        },
      ];
    }),
  );
  const byKey = new Map(views.map((view) => [view.key, view]));
  if (byKey.size !== views.length)
    throw new EntityDeclarationError("Related view keys must be unique.");
  for (const view of views) {
    if (!view.inverseKey) continue;
    const inverse = byKey.get(view.inverseKey);
    if (
      !inverse ||
      inverse.source !== view.target ||
      inverse.target !== view.source ||
      inverse.inverseKey !== view.key
    )
      throw new EntityDeclarationError(
        `${view.key}.view.inverseKey must name a reciprocal related view.`,
      );
  }
  return views;
};

export const renderRelatedViewArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const views = compileRelatedViews(entities);
  const registry = views.map(({ filter: _filter, ...view }) => view);
  const filterSpec = Object.fromEntries(
    entities.map((entity) => {
      const fields = new Map<string, Record<string, unknown>>();
      for (const view of views.filter(
        (candidate) => candidate.source === entity.key && candidate.filter,
      )) {
        const prefix = relatedFilterPrefix(view);
        const previous = fields.get(`${prefix}Id`);
        const currentMember =
          entities.find((target) => target.key === view.target)
            ?.currentMember === true;
        const idSpec = {
          kind: "relatedId",
          target: view.target,
          ...(currentMember ? { currentMember: true } : {}),
        };
        if (
          previous !== undefined &&
          JSON.stringify(previous) !== JSON.stringify(idSpec)
        )
          throw new EntityDeclarationError(
            `${entity.key} has conflicting related filter prefix ${prefix}.`,
          );
        fields.set(`${prefix}Id`, idSpec);
        fields.set(`${prefix}PresenceFilter`, { kind: "relatedPresence" });
        fields.set(`${prefix}Search`, { kind: "relatedSearch" });
      }
      return [entity.key, Object.fromEntries(fields)] as const;
    }),
  );
  return [
    {
      relativePath: "packages/schemas/src/generated/related-views.gen.ts",
      source: tsModule({
        consts: [{ name: "relatedViewRegistry", value: registry }],
      }),
    },
    {
      relativePath:
        "packages/schemas/src/generated/related-view-filters.gen.ts",
      source: tsModule({
        imports: [
          {
            from: "../entity-contract-helpers",
            names: ["compileRelatedFilterFields"],
          },
        ],
        consts: [
          {
            name: "relatedFilterFieldSpec",
            exported: false,
            value: filterSpec,
          },
        ],
        bindings: [
          {
            name: "relatedFilterFieldsByEntity",
            factory: "compileRelatedFilterFields",
            args: [tsReference("relatedFilterFieldSpec")],
          },
        ],
      }),
    },
  ];
};
