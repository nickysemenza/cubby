import {
  isSlotListView,
  listViewId,
} from "@cubby/schemas/entity-definitions/presentation-types";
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
 * The compact search-param spec for one filter descriptor. Every codec is built
 * on `urlStringParam` (never a bare `z.string()`): the router JSON-parses each
 * param first, so `?q=486242` arrives as a number and `?future=true` as a
 * boolean, and a plain string schema would drop both silently.
 */
const searchCodecSpec = (
  descriptor: FilterDescriptor,
  alias: (ref: SourceRef) => string,
): unknown => {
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
      if (descriptor.brandRef === null) return "s";
      return tokens.length > 0
        ? ["i", descriptor.brandRef.entity, tokens]
        : ["i", descriptor.brandRef.entity];
    }
    case "multiselect": {
      // Options resolved at runtime (`optionsKey` / `optionsRef`) have no
      // static roster to validate against.
      if (descriptor.schemaRef === null && descriptor.options === null)
        return "s";
      const base =
        descriptor.options !== null
          ? descriptor.options.map(({ value }) => value)
          : tsReference(alias(descriptor.schemaRef!));
      return tokens.length > 0 ? ["e", base, tokens] : ["e", base];
    }
    default:
      return "s";
  }
};

/**
 * Intern string arrays that appear more than once across entities (shared
 * sentinel lists, machinery stages, data-quality statuses, exclude twins,
 * share modes, view sets) so the generated route-tree module stays compact.
 */
function internRepeatedStringArrays(
  specs: Record<string, Record<string, unknown>>,
) {
  const isStringArray = (value: unknown): value is readonly string[] =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string");

  const counts = new Map<string, { value: readonly string[]; count: number }>();
  const countLeafArrays = (value: unknown) => {
    if (isStringArray(value)) {
      // Only intern actual option/sentinel/value arrays, never a 2-element
      // `["i", entity]` tuple whose first element is a tag.
      const key = JSON.stringify(value);
      const existing = counts.get(key);
      if (existing) existing.count += 1;
      else counts.set(key, { value, count: 1 });
      return;
    }
    if (Array.isArray(value)) {
      // Spec tuple `[tag, ...args]`: inspect args (skip tag at index 0).
      for (let i = 1; i < value.length; i += 1) countLeafArrays(value[i]);
    } else if (
      value !== null &&
      typeof value === "object" &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      for (const entry of Object.values(value)) countLeafArrays(entry);
    }
  };
  countLeafArrays(specs);

  const pool = new Map<string, string>();
  const poolConsts: {
    name: string;
    exported: false;
    value: readonly string[];
  }[] = [];
  let index = 0;
  for (const [key, { value, count }] of [...counts.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (count > 1 && key.length > 10) {
      const name = `a${index}`;
      index += 1;
      pool.set(key, name);
      poolConsts.push({ name, exported: false, value });
    }
  }

  const replaceLeafArrays = (value: unknown): unknown => {
    if (isStringArray(value)) {
      const pooled = pool.get(JSON.stringify(value));
      return pooled ? tsReference(pooled) : value;
    }
    if (Array.isArray(value)) {
      return [value[0], ...value.slice(1).map(replaceLeafArrays)];
    }
    if (
      value !== null &&
      typeof value === "object" &&
      Object.getPrototypeOf(value) === Object.prototype
    ) {
      return Object.fromEntries(
        Object.entries(value).map(([k, entry]) => [
          k,
          replaceLeafArrays(entry),
        ]),
      );
    }
    return value;
  };

  return {
    poolConsts,
    specs: replaceLeafArrays(specs),
  };
}

/**
 * `entity-search.gen.ts`: one `{ schema, validate, defaults }` per entity.
 * `validate` / `schema` are the list route's `validateSearch` (manifest filter
 * keys, the shared table keys, and `create` for a dialog-created entity);
 * `defaults` names every key, because `stripSearchParams(defaults)` strips only
 * the keys it is given. Hand-written routes compose route-only keys on top of
 * `schema`.
 */
export const renderSearchArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const { filters: filterEntities } = entityProjectionMaps(entities);
  const refs = sourceRefImports(
    filterEntities.flatMap(({ filterDescriptors }) =>
      filterDescriptors.flatMap(({ kind, options, schemaRef }) =>
        kind === "multiselect" && options === null && schemaRef !== null
          ? [schemaRef]
          : [],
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
  const rawSpecs = Object.fromEntries(
    filterEntities.map((entity) => {
      const primarySearch = resolvedPrimarySearch(entity);
      const filterDescriptors = entity.filterDescriptors.filter(
        (descriptor) => descriptor.urlKey !== primarySearch?.key,
      );
      const fields: [string, unknown][] = [];
      if (primarySearch) {
        fields.push([primarySearch.key, "s"]);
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
      if (dialog) fields.push(["create", "b"]);
      if (viewChoices.length > 1)
        fields.push(["view", ["c", [...viewChoices, ...viewAliases]]]);
      for (const key of slotKeys) fields.push([key, "s"]);
      if (timeline) {
        fields.push(["timelineFrom", "d"]);
        fields.push(["timelineTo", "d"]);
        fields.push(["timelineOrder", ["c", ["asc", "desc"]]]);
        fields.push(["timelineMode", ["c", ["events", "lifecycles"]]]);
      }
      // The nested/flat switch and the Group by choice are URL state, so a
      // reload or shared link keeps the presentation; absent is the default.
      const nestToggle = entity.inspector.list.tree?.toggle === true;
      const grouped = groupKeys.length > 0;
      if (nestToggle) fields.push(["nest", ["c", ["on", "off"]]]);
      if (grouped) fields.push(["groupBy", ["g", groupKeys]]);
      if (pivot)
        fields.push(["share", ["c", ["count", "row", "column", "total"]]]);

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
  const { poolConsts, specs } = internRepeatedStringArrays(rawSpecs);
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
          ...poolConsts,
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
      }),
    },
  ];
};
