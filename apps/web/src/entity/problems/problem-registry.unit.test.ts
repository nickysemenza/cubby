import { entitySchema } from "@cubby/schemas/entity";
import { problemQueryDeclarations } from "@cubby/schemas/entity-definitions/problems/problem-registry";
import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import { describe, expect, it } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import {
  problemFilterPatch,
  problemFilterSpecs,
} from "~/server/generic/problems/repo/problem-filter-semantics";

import { getEntityFilters } from "../filter-manifest";
import {
  buildFiltersFromManifest,
  decodeFilters,
  encodeFilters,
} from "../filters";
import type { FilterSpecCore } from "../filters";

const queryClient = await metadataQueryClient();

describe("Problem Query UI adapter alignment", () => {
  it("keeps Problem semantics URL-serializable and aligned with the UI adapter", () => {
    for (const [entity, coreSpecs] of Object.entries(problemFilterSpecs)) {
      const parsedEntity = entitySchema.safeParse(entity);
      if (!parsedEntity.success) {
        throw new Error(`Unknown Problem filter entity: ${entity}`);
      }
      const uiSpecs = new Map(
        getEntityFilters(queryClient, parsedEntity.data).map((spec) => [
          spec.columnId,
          spec,
        ]),
      );
      const urlKeys = new Set<string>(
        generatedEntityListFields[parsedEntity.data].filterUrlKeys,
      );

      for (const core of coreSpecs) {
        // Bound help text is the editor's, not a Problem semantic.
        const bounds = (range: FilterSpecCore["range"]) => {
          if (!range?.number) return range;
          const { describe: _describe, ...number } = range.number;
          return { ...range, number };
        };
        const semantic = (spec: FilterSpecCore) => ({
          columnId: spec.columnId,
          field: spec.field,
          kind: spec.kind,
          urlKey: spec.urlKey,
          nullableField: spec.nullable?.field,
          range: bounds(spec.range),
        });
        const normalized = semantic(core);
        const ui = uiSpecs.get(core.columnId);
        expect(
          ui,
          `${entity}.${core.columnId} needs a UI adapter spec`,
        ).toBeDefined();
        expect(urlKeys.has(normalized.urlKey ?? normalized.columnId)).toBe(
          true,
        );
        expect(ui?.field ?? ui?.columnId).toBe(
          normalized.field ?? normalized.columnId,
        );
        expect(ui?.kind).toBe(normalized.kind);
        expect(ui?.urlKey).toBe(normalized.urlKey);
        expect(ui?.nullable?.field).toBe(normalized.nullableField);
        expect(bounds(ui?.range)).toEqual(normalized.range);
      }
    }
  });

  it("round-trips every exact assembly through the shared URL codec", () => {
    for (const definition of problemQueryDeclarations()) {
      if (definition.source.kind !== "entity") continue;
      const { entity, filters } = definition.source;
      const specs = getEntityFilters(queryClient, entity);
      const values = new Map(filters.map(({ id, value }) => [id, value]));
      const encoded = encodeFilters(specs, (columnId) => values.get(columnId));
      const decoded = new Map(
        decodeFilters(specs, encoded).map((f) => [f.id, f.value]),
      );

      // oxlint-disable-next-line vitest/valid-expect -- The second argument is an assertion label for this table-driven check.
      expect(
        buildFiltersFromManifest(specs, (columnId) => decoded.get(columnId)),
        definition.key,
      ).toEqual(problemFilterPatch(entity, filters));
    }
  });
});
