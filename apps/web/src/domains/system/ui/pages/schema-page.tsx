import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import {
  entityRecordsInputSchema,
  type EntityRecordsInput,
} from "~/contracts/entity-records.schema";
import {
  schemaSearchSchema,
  schemaViewSchema,
  type SchemaView,
} from "~/domains/system/ui/schema-search";
import { Page } from "~/entity/page/page";
import { EntityManifestGrid } from "~/entity/platform/entity-manifest-grid";
import { EntityRecordsTab } from "~/entity/platform/entity-records-tab";
import { useTabParam } from "~/lib/hooks/use-tab-param";
import { Picker } from "~/ui/forms/picker";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/_authenticated/system/schema");

const SCHEMA_VIEWS = [
  { value: "entities", label: "Entities" },
  { value: "overrides", label: "Overrides" },
  { value: "relations", label: "Relations" },
  { value: "photos", label: "Photo categories" },
  { value: "graph", label: "Reference graph" },
  { value: "records", label: "Records" },
] as const satisfies readonly { value: SchemaView; label: string }[];

export function SchemaPage() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/system/schema" });
  const viewTab = useTabParam(
    search.view,
    "entities",
    schemaViewSchema,
    (next) =>
      void navigate({
        search: (previous) => ({ ...previous, view: next }),
      }),
  );
  const activeView = viewTab.value;
  const recordsSearch = entityRecordsInputSchema.parse({
    ...search,
    direction: search.recordsDirection,
  });
  const changeRecordsSearch = useCallback(
    (patch: Partial<EntityRecordsInput>) => {
      const { direction, ...filters } = patch;
      void navigate({
        search: (previous) => ({
          ...schemaSearchSchema.parse(previous),
          ...filters,
          recordsDirection:
            direction ?? schemaSearchSchema.parse(previous).recordsDirection,
          view: "records",
        }),
      });
    },
    [navigate],
  );
  return (
    <Page variant="list" title="Schema" layout="full" bodyGutter="standard">
      <Stack gap="md">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Picker
            mode="segmented"
            label="Schema view"
            compact
            options={SCHEMA_VIEWS}
            value={viewTab.value}
            onValueChange={viewTab.onValueChange}
          />
        </div>
        {activeView === "records" ? (
          <EntityRecordsTab
            search={recordsSearch}
            onChange={changeRecordsSearch}
          />
        ) : (
          <EntityManifestGrid
            selected={search.entity ?? null}
            sheet={activeView}
            active
            onSelect={(selected) =>
              void navigate({
                replace: true,
                search: (previous) => ({
                  ...previous,
                  entity: selected ?? undefined,
                }),
              })
            }
            onSheetChange={(next) => viewTab.onValueChange(next)}
          />
        )}
      </Stack>
    </Page>
  );
}
