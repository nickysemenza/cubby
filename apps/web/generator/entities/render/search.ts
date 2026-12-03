import {
  isSlotListView,
  listViewId,
} from "@cubby/schemas/entity-definitions/definition";
import {
  FILTER_ALL,
  FILTER_ANY,
  FILTER_NONE,
} from "@cubby/schemas/filter-sentinel-fields";
import { CURRENT_MEMBER_FILTER } from "@cubby/shared/filter";
import { tsModule, tsReference } from "../../artifacts.ts";
import {
  type CompiledEntity,
  type EntityArtifacts,
  EntityDeclarationError,
  type FilterDescriptor,
  type SourceRef,
} from "../declarations.ts";
import { entityProjectionMaps } from "./capabilities.ts";
import { sourceRefImports } from "./filters.ts";
import { resolvedPrimarySearch } from "./shared.ts";

/**
 * The search-param spec for one filter descriptor. Every codec is built on
 * `urlStringParam` (never a bare `z.string()`): the router JSON-parses each
 * param first, so `?q=486242` arrives as a number and `?future=true` as a
 * boolean, and a plain string schema would drop both silently.
 */
const searchCodecSpec = (
  descriptor: FilterDescriptor,
  alias: (ref: SourceRef) => string,
) => {
  // The non-value items the filter UI writes into this key's list: Any /
  // No value, Match all, `@me` (resolved server-side) and declared sentinels.
  const tokens = [
    ...(descriptor.nullable === null ? [] : [FILTER_ANY, FILTER_NONE]),
    ...(descriptor.match === null ? [] : [FILTER_ALL]),
    ...(descriptor.currentMember ? [CURRENT_MEMBER_FILTER] : []),
    ...(descriptor.sentinels ?? []).map(({ value }) => value),
  ];
  switch (descriptor.kind) {
    case "idMulti": {
      if (descriptor.brandRef === null) return { kind: "string" };
      return {
        kind: "shortcodeList",
        entity: descriptor.brandRef.entity,
        ...(tokens.length > 0 ? { sentinels: tokens } : {}),
      };
    }
    case "multiselect": {
      // Options resolved at runtime (`optionsKey` / `optionsRef`) have no
      // static roster to validate against.
      if (descriptor.schemaRef === null && descriptor.options === null)
        return { kind: "string" };
      return {
        kind: "enumList",
        ...(descriptor.schemaRef !== null
          ? { schema: tsReference(alias(descriptor.schemaRef)) }
          : { options: descriptor.options!.map(({ value }) => value) }),
        ...(tokens.length > 0 ? { tokens } : {}),
      };
    }
    default:
      return { kind: "string" };
  }
};

/**
 * `entity-search.gen.ts`: one `{ schema, defaults }` per entity. `schema` is
 * the list route's `validateSearch` (manifest filter keys, the shared table
 * keys, and `create` for a dialog-created entity); `defaults` names every
 * key, because `stripSearchParams(defaults)` strips only the keys it is
 * given. Hand-written routes compose route-only keys on top of `schema.shape`.
 */
export const renderSearchArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const { filters: filterEntities } = entityProjectionMaps(entities);
  const refs = sourceRefImports(
    filterEntities.flatMap(({ filterDescriptors }) =>
      filterDescriptors.flatMap(({ kind, schemaRef }) =>
        kind === "multiselect" && schemaRef !== null ? [schemaRef] : [],
      ),
    ),
    "searchRef",
  );
  const tableKeys = [
    "sort",
    "page",
    "pageSize",
    "worklist",
    "filters",
    "rowLines",
  ];
  const timelineKeys = [
    "timelineFrom",
    "timelineTo",
    "timelineOrder",
    "timelineMode",
  ];
  const specs = Object.fromEntries(
    filterEntities.map((entity) => {
      const primarySearch = resolvedPrimarySearch(entity);
      const filterDescriptors = entity.filterDescriptors.filter(
        (descriptor) => descriptor.urlKey !== primarySearch?.key,
      );
      const fields: [string, Record<string, unknown>][] = [];
      if (primarySearch) {
        fields.push([primarySearch.key, { kind: "string" }]);
      }
      for (const descriptor of filterDescriptors) {
        fields.push([
          descriptor.urlKey,
          searchCodecSpec(descriptor, refs.alias),
        ]);
        // An Exclude key lists values only: no Any / No value or Match all.
        if (descriptor.exclude !== null) {
          fields.push([
            descriptor.exclude.field,
            searchCodecSpec(
              { ...descriptor, exclude: null, nullable: null, match: null },
              refs.alias,
            ),
          ]);
        }
      }
      const dialog = entity.route?.create === "dialog";
      // Declared list views: `view` is an enum over their ids when there is
      // more than one (the first is the default, so it is never written);
      // a slot view's route-only keys ride along as plain strings; a
      // timeline view (list or detail) reads the shared timeline window.
      const views = entity.inspector.list.views;
      const viewIds = views.map(listViewId);
      const viewAliases = Object.keys(entity.inspector.list.viewAliases);
      // Two slot views may share a key (a calendar and its nutrition view
      // both read `date`); one key is emitted once.
      const slotKeys = [
        ...new Set(
          views.flatMap((view) =>
            isSlotListView(view) ? view.searchKeys : [],
          ),
        ),
      ];
      const timeline =
        entity.timeline !== null &&
        (views.includes("timeline") ||
          entity.inspector.detail.sections.some(
            (section) => section.kind === "timeline",
          ));
      // Pivot is built in, not declared: any list with two groupable
      // choices offers it beside its declared views (PIVOT_VIEW_ID).
      const groupKeys = entity.listFields.grouping
        .filter(({ reason }) => reason === null)
        .map(({ key }) => key);
      const pivot = groupKeys.length >= 2;
      const viewChoices = [...viewIds, ...(pivot ? ["pivot"] : [])];
      if (dialog) fields.push(["create", { kind: "booleanFlag" }]);
      if (viewChoices.length > 1)
        fields.push([
          "view",
          { kind: "enumCatch", values: [...viewChoices, ...viewAliases] },
        ]);
      for (const key of slotKeys) fields.push([key, { kind: "string" }]);
      if (timeline) {
        fields.push(["timelineFrom", { kind: "plainDate" }]);
        fields.push(["timelineTo", { kind: "plainDate" }]);
        fields.push([
          "timelineOrder",
          { kind: "enumCatch", values: ["asc", "desc"] },
        ]);
        fields.push([
          "timelineMode",
          { kind: "enumCatch", values: ["events", "lifecycles"] },
        ]);
      }
      // The nested/flat switch and the Group by choice are URL state, so a
      // reload or shared link keeps the presentation; absent is the default.
      const nestToggle = entity.inspector.list.tree?.toggle === true;
      const grouped = groupKeys.length > 0;
      if (nestToggle)
        fields.push(["nest", { kind: "enumCatch", values: ["on", "off"] }]);
      if (grouped)
        fields.push(["groupBy", { kind: "groupBy", keys: groupKeys }]);
      if (pivot)
        fields.push([
          "share",
          { kind: "enumCatch", values: ["count", "row", "column", "total"] },
        ]);

      const keys = [
        ...(primarySearch ? [primarySearch.key] : []),
        ...filterDescriptors.map(({ urlKey }) => urlKey),
        ...filterDescriptors.flatMap(({ exclude }) =>
          exclude === null ? [] : [exclude.field],
        ),
        ...tableKeys,
        ...(dialog ? ["create"] : []),
        ...(viewChoices.length > 1 ? ["view"] : []),
        ...slotKeys,
        ...(timeline ? timelineKeys : []),
        ...(nestToggle ? ["nest"] : []),
        ...(grouped ? ["groupBy"] : []),
        ...(pivot ? ["share"] : []),
      ];
      if (new Set(keys).size !== keys.length)
        throw new EntityDeclarationError(
          `${entity.key} list search keys collide: ${keys.filter((key, index) => keys.indexOf(key) !== index).join(", ")}.`,
        );
      return [entity.key, Object.fromEntries(fields)] as const;
    }),
  );
  return [
    {
      relativePath: "apps/web/src/entity/generated/entity-search.gen.ts",
      source: tsModule({
        imports: [
          ...refs.entries,
          {
            from: "../model/entity-search-compiler",
            names: ["compileEntitySearchMap"],
          },
        ],
        consts: [
          {
            name: "entitySearchSpecs",
            exported: false,
            value: specs,
          },
        ],
        bindings: [
          {
            name: "entitySearch",
            factory: "compileEntitySearchMap",
            args: [tsReference("entitySearchSpecs")],
          },
        ],
        exports: [
          {
            from: "../model/entity-search-compiler",
            names: ["entityFilterUrlKeys"],
          },
        ],
      }),
    },
  ];
};
