import { entitySchema, type Entity } from "@cubby/schemas/entity";
import { viewManifest } from "@cubby/schemas/entity-definitions/problems/view-problems";
import { describe, expect, it } from "vitest";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import {
  compileProblemFilters,
  findUnexpandedRangeFilter,
  problemFilterPatch,
} from "~/server/generic/problems/repo/problem-filter-semantics";

import { getEntityFilters } from "../filter-manifest";
import { buildFiltersFromManifest, isMultiFilterKind } from "../filters";
import { isViewActive, viewsForEntity } from "./view-manifest";

const queryClient = await metadataQueryClient();

type ViewFilterish = { id: string; value: string | string[] };
const entityFromKey = (value: string): Entity | undefined =>
  entitySchema.safeParse(value).data;

// A `.tsx` test, so it runs under the `ui` vitest project: cross-checking a
// view's filter ids against the manifest means importing `filter-manifest.tsx`,
// which the alias-free `unit` project can't load. `view-manifest.ts` itself
// uses the explicit metadata scope installed above.

describe("view manifest", () => {
  // Filter ids, static range presets, value kinds, ids and
  // layout/sort columns are checked at generation time
  // (`validateSavedViews` in apps/web/generator/entities/compile.ts).
  it("never pins a range preset that expands to nothing", () => {
    // The silent-widening case (#785): a range spec returns an EMPTY patch for
    // any preset outside its closed set, and `buildFiltersFromManifest` merges
    // that empty patch as a no-op. The compiler checks static presets; this
    // asks the runtime expander, which also covers `expandRef` presets.
    for (const [entity, views] of Object.entries(viewManifest)) {
      const parsedEntity = entityFromKey(entity);
      if (!parsedEntity) continue;
      const specs = getEntityFilters(queryClient, parsedEntity);
      for (const view of views ?? []) {
        const unexpanded = findUnexpandedRangeFilter(specs, view.filters);
        // oxlint-disable-next-line vitest/valid-expect -- The second argument is an assertion label for this table-driven check.
        expect(
          unexpanded,
          `view "${entity}/${view.id}" pins range filter "${unexpanded?.id}" = ` +
            `"${String(unexpanded?.value)}", which expands to nothing`,
        ).toBeUndefined();
      }
    }
  });

  it("returns no views for an entity that declares none", () => {
    expect(viewsForEntity(queryClient, "device")).toEqual([]);
    expect(viewsForEntity(queryClient, undefined)).toEqual([]);
  });
});

describe("isViewActive", () => {
  const view = {
    id: "v",
    label: "V",
    description: "",
    filters: [{ id: "trade", value: ["other"] }],
    sort: [{ id: "date", desc: false }],
  };

  it("matches identical filter and sort state", () => {
    expect(
      isViewActive(
        view,
        [{ id: "trade", value: ["other"] }],
        [{ id: "date", desc: false }],
      ),
    ).toBe(true);
  });

  it("drops the checkmark when a filter is edited by hand", () => {
    expect(
      isViewActive(
        view,
        [{ id: "trade", value: ["labor"] }],
        [{ id: "date", desc: false }],
      ),
    ).toBe(false);
  });

  it("drops the checkmark when an extra filter is added", () => {
    expect(
      isViewActive(
        view,
        [
          { id: "trade", value: ["other"] },
          { id: "future", value: "true" },
        ],
        [{ id: "date", desc: false }],
      ),
    ).toBe(false);
  });

  it("drops the checkmark when the sort is changed", () => {
    expect(
      isViewActive(
        view,
        [{ id: "trade", value: ["other"] }],
        [{ id: "date", desc: true }],
      ),
    ).toBe(false);
  });

  it("ignores sort for a view that doesn't pin one", () => {
    const noSort = { ...view, sort: undefined };
    expect(
      isViewActive(
        noSort,
        [{ id: "trade", value: ["other"] }],
        [{ id: "name", desc: true }],
      ),
    ).toBe(true);
  });
});

/**
 * A view's filter value has to be shaped the way `decodeFilters` shapes the
 * same filter from a URL — array for a multi kind, bare string otherwise.
 *
 * Get it wrong and the view still *applies* (the expanders normalize via
 * `single()`), but `isViewActive` compares by identity, so the checkmark never
 * lights and the view looks broken while working. That asymmetry is exactly
 * why this is asserted rather than eyeballed.
 */
describe("view filter values match the shape decodeFilters produces", () => {
  it.each(
    Object.entries(viewManifest).flatMap(([entity, views]) =>
      (views ?? []).flatMap((view) =>
        view.filters.map(
          (filter) =>
            [entity, view.id, filter] satisfies [string, string, ViewFilterish],
        ),
      ),
    ),
  )("%s / %s — %o", (entity, _viewId, filter) => {
    const parsedEntity = entityFromKey(entity);
    if (!parsedEntity) return;
    const spec = getEntityFilters(queryClient, parsedEntity).find(
      (candidate) => candidate.columnId === filter.id,
    );
    expect(spec, `no filter spec for ${filter.id}`).toBeDefined();
    if (!spec) return;
    expect(Array.isArray(filter.value)).toBe(isMultiFilterKind(spec.kind));
  });
});

describe("problem-backed views", () => {
  const backed = Object.entries(viewManifest).flatMap(([entity, views]) =>
    (views ?? [])
      .filter((view) => view.problem)
      .flatMap((view) => {
        const parsedEntity = entityFromKey(entity);
        return parsedEntity ? [{ entity: parsedEntity, view }] : [];
      }),
  );

  it.each(backed)(
    "$entity/$view.id resolves to the canonical Problem assembly",
    ({ entity, view }) => {
      // The table and Problem runner start from exactly the same assembly. The
      // UI compiler and server-safe compiler must therefore agree without a
      // second `serverFilters` declaration that could drift.
      const values = new Map(view.filters.map((f) => [f.id, f.value]));
      expect(
        buildFiltersFromManifest(
          getEntityFilters(queryClient, entity),
          (columnId) => values.get(columnId),
        ),
      ).toEqual(problemFilterPatch(entity, view.filters));
    },
  );

  it("never pins a filter the repo layer would receive unresolved", () => {
    // Server workflows resolve public shortcodes into uuids in their list
    // callback BEFORE the repo sees them (`resolveLocationId` in
    // routers/inventory.ts is the canonical example). The Problems service
    // calls the repo list functions directly, on one pinned connection, so it
    // skips that step — which is fine only while no view declares an id filter.
    //
    // A view that pinned `locationIdFilter` would hand a `LOC-` code to code
    // expecting a uuid: it would match nothing and the section would silently
    // read zero. Fail here instead, loudly, at the moment someone declares one.
    for (const { entity, view } of backed) {
      for (const field of Object.keys(
        compileProblemFilters(entity, view.filters),
      )) {
        expect(
          /Id$|IdFilter$/.test(field),
          `view "${entity}/${view.id}" pins "${field}", which the repo expects already resolved — teach the service to resolve it first`,
        ).toBe(false);
      }
    }
  });
});
