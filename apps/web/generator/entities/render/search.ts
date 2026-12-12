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
import { compileRelatedViews } from "./related-views.ts";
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

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((entry) => typeof entry === "string");

const walkLeafArrays = (
  value: unknown,
  visit: (arr: readonly string[]) => void,
) => {
  if (isStringArray(value)) {
    visit(value);
    return;
  }
  if (Array.isArray(value)) {
    // Spec tuple `[tag, ...args]`: inspect args (skip tag at index 0).
    for (let i = 1; i < value.length; i += 1) walkLeafArrays(value[i], visit);
  } else if (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    for (const entry of Object.values(value)) walkLeafArrays(entry, visit);
  }
};

const replaceLeafArraysWith = (
  value: unknown,
  lookup: (key: string) => string | undefined,
): unknown => {
  if (isStringArray(value)) {
    const pooled = lookup(JSON.stringify(value));
    return pooled ? tsReference(pooled) : value;
  }
  if (Array.isArray(value)) {
    return [
      value[0],
      ...value.slice(1).map((entry) => replaceLeafArraysWith(entry, lookup)),
    ];
  }
  if (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([k, entry]) => [
        k,
        replaceLeafArraysWith(entry, lookup),
      ]),
    );
  }
  return value;
};

/**
 * Intern string arrays shared across >= 2 entities into `entity-search-pool.gen.ts`,
 * and arrays repeated >= 2 times inside a single entity as local consts in that
 * entity's own `entity-search.<entity>.gen.ts` module.
 */
function internSearchArrays(rawSpecs: Record<string, Record<string, unknown>>) {
  const entityPresence = new Map<
    string,
    { value: readonly string[]; entities: Set<string> }
  >();
  for (const [entityKey, spec] of Object.entries(rawSpecs)) {
    walkLeafArrays(spec, (arr) => {
      const key = JSON.stringify(arr);
      if (key.length <= 10) return;
      const existing = entityPresence.get(key);
      if (existing) existing.entities.add(entityKey);
      else
        entityPresence.set(key, {
          value: arr,
          entities: new Set([entityKey]),
        });
    });
  }

  const sharedPool = new Map<string, string>();
  const sharedPoolConsts: {
    name: string;
    exported: true;
    value: readonly string[];
  }[] = [];
  let sharedIndex = 0;
  for (const [key, { value, entities }] of [...entityPresence.entries()].sort(
    (a, b) => a[0].localeCompare(b[0]),
  )) {
    if (entities.size > 1) {
      const name = `a${sharedIndex}`;
      sharedIndex += 1;
      sharedPool.set(key, name);
      sharedPoolConsts.push({ name, exported: true, value });
    }
  }

  const perEntity = Object.fromEntries(
    Object.entries(rawSpecs).map(([entityKey, spec]) => {
      const localCounts = new Map<
        string,
        { value: readonly string[]; count: number }
      >();
      const usedShared = new Set<string>();
      walkLeafArrays(spec, (arr) => {
        const key = JSON.stringify(arr);
        const shared = sharedPool.get(key);
        if (shared) {
          usedShared.add(shared);
          return;
        }
        if (key.length <= 10) return;
        const existing = localCounts.get(key);
        if (existing) existing.count += 1;
        else localCounts.set(key, { value: arr, count: 1 });
      });
      const localPool = new Map<string, string>();
      const localConsts: {
        name: string;
        exported: false;
        value: readonly string[];
      }[] = [];
      let localIndex = 0;
      for (const [key, { value, count }] of [...localCounts.entries()].sort(
        (a, b) => a[0].localeCompare(b[0]),
      )) {
        if (count > 1) {
          const name = `l${localIndex}`;
          localIndex += 1;
          localPool.set(key, name);
          localConsts.push({ name, exported: false, value });
        }
      }
      const replaced = replaceLeafArraysWith(
        spec,
        (key) => sharedPool.get(key) ?? localPool.get(key),
      );
      return [
        entityKey,
        {
          usedShared: [...usedShared].sort(),
          localConsts,
          spec: replaced,
        },
      ] as const;
    }),
  );

  return { sharedPoolConsts, perEntity };
}

/**
 * Per-entity `entity-search.<entity>.gen.ts` modules + `entity-search-pool.gen.ts`
 * + thin `entity-search.gen.ts` barrel: one `{ schema, validate, defaults }` per
 * entity. `validate` / `schema` are the list route's `validateSearch` (manifest
 * filter keys, the shared table keys, and `create` for a dialog-created entity);
 * `defaults` names every key, because `stripSearchParams(defaults)` strips only
 * the keys it is given. Hand-written routes compose route-only keys on top of
 * `schema`.
 */
export const renderSearchArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const { filters: filterEntities } = entityProjectionMaps(entities);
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
  const entityRefs = new Map<
    string,
    ReturnType<typeof sourceRefImports>["entries"]
  >();
  const rawSpecs = Object.fromEntries(
    filterEntities.map((entity) => {
      const refs = sourceRefImports(
        entity.filterDescriptors.flatMap(({ kind, options, schemaRef }) =>
          kind === "multiselect" && options === null && schemaRef !== null
            ? [schemaRef]
            : [],
        ),
        "searchRef",
      );
      entityRefs.set(entity.key, refs.entries);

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

  const { sharedPoolConsts, perEntity } = internSearchArrays(rawSpecs);

  const byKey = new Map(entities.map((entity) => [entity.key, entity]));
  const relatedFilterEntries = new Map<string, string>();
  for (const view of compileRelatedViews(entities)) {
    if (!view.listFilter) continue;
    const targetEntity = byKey.get(view.target);
    const descriptor = targetEntity?.filterDescriptors.find(
      (candidate) => candidate.columnId === view.listFilter,
    );
    if (!descriptor || descriptor.kind !== "idMulti") {
      throw new EntityDeclarationError(
        `Related view ${view.key} references non-idMulti filter ${view.target}.${view.listFilter}.`,
      );
    }
    relatedFilterEntries.set(
      `${view.target}:${view.listFilter}`,
      descriptor.urlKey,
    );
  }
  const relatedFilterUrlKeys = Object.fromEntries(
    [...relatedFilterEntries.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    ),
  );

  return [
    {
      relativePath:
        "apps/web/src/entity/generated/entity-related-filter-keys.gen.ts",
      source: tsModule({
        consts: [
          {
            name: "relatedFilterUrlKeys",
            value: relatedFilterUrlKeys,
          },
        ],
      }),
    },
    {
      relativePath: "apps/web/src/entity/generated/entity-search-pool.gen.ts",
      source: tsModule({
        consts: sharedPoolConsts,
      }),
    },
    ...filterEntities.map((entity) => {
      const entry = perEntity[entity.key]!;
      return {
        relativePath: `apps/web/src/entity/generated/entity-search.${entity.key}.gen.ts`,
        source: tsModule({
          imports: [
            ...(entityRefs.get(entity.key) ?? []),
            ...(entry.usedShared.length > 0
              ? [
                  {
                    from: "./entity-search-pool.gen",
                    names: entry.usedShared,
                  },
                ]
              : []),
            {
              from: "../model/entity-search-compiler",
              names: ["compileEntitySearchEntry"],
            },
          ],
          consts: [
            ...entry.localConsts,
            {
              name: "entitySearchSpec",
              exported: false,
              value: entry.spec,
            },
          ],
          bindings: [
            {
              name: "search",
              factory: "compileEntitySearchEntry",
              args: [tsReference("entitySearchSpec")],
            },
          ],
        }),
      };
    }),
    {
      relativePath: "apps/web/src/entity/generated/entity-search.gen.ts",
      source: tsModule({
        imports: filterEntities.map((entity, index) => ({
          from: `./entity-search.${entity.key}.gen`,
          names: [`search as s${index}`],
        })),
        consts: [
          {
            name: "entitySearch",
            value: Object.fromEntries(
              filterEntities.map((entity, index) => [
                entity.key,
                tsReference(`s${index}`),
              ]),
            ),
          },
        ],
      }),
    },
  ];
};
