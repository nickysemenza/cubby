import { entitySchema } from "@cubby/schemas/entity";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { z } from "zod";

import {
  entityRecordsInputSchema,
  type EntityRecordsInput,
} from "~/contracts/entity-records.schema";
import { Page } from "~/entity/page/page";
import { EntityManifestGrid } from "~/entity/platform/entity-manifest-grid";
import { EntityRecordsTab } from "~/entity/platform/entity-records-tab";
import { schemaSheetSchema } from "~/entity/platform/schema-sheet";
import { useTabParam } from "~/lib/hooks/use-tab-param";
import { pageTitle } from "~/lib/page-title";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";

const tabSchema = z.enum(["schema", "records"]);
const searchSchema = z.object({
  ...entityRecordsInputSchema.omit({ direction: true }).partial().shape,
  recordsDirection: z.enum(["asc", "desc"]).optional(),
  // The schema sheet is the default and stays off the URL.
  tab: tabSchema.optional().catch(undefined),
  entity: entitySchema.optional().catch(undefined),
  // Schema sub-sheet; the entities sheet is the default and stays off the URL.
  sheet: schemaSheetSchema.optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/schema")({
  validateSearch: searchSchema,
  component: SchemaRoute,
  head: () => ({ meta: [{ title: pageTitle("Schema") }] }),
});

function SchemaRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: "/system/schema" });
  const recordsSearch = entityRecordsInputSchema.parse({
    ...search,
    direction: search.recordsDirection,
  });
  const changeRecordsSearch = useCallback(
    (patch: Partial<EntityRecordsInput>) => {
      const { direction, ...filters } = patch;
      void navigate({
        search: (previous) => ({
          ...searchSchema.parse(previous),
          ...filters,
          recordsDirection:
            direction ?? searchSchema.parse(previous).recordsDirection,
          tab: "records",
        }),
      });
    },
    [navigate],
  );
  const tabs = useTabParam(search.tab, "schema", tabSchema, (next) =>
    navigate({
      search: (previous) => ({
        ...previous,
        tab: next === "schema" ? undefined : next,
      }),
    }),
  );
  return (
    <Page variant="list" listChrome="workbench" title="Schema">
      <Tabs value={tabs.value} onValueChange={tabs.onValueChange}>
        <TabsList
          variant="line"
          className="h-auto max-w-full flex-wrap justify-start gap-2 [&>[data-slot=tabs-trigger]]:flex-none"
        >
          <TabsTrigger value="schema">Schema</TabsTrigger>
          <TabsTrigger value="records">Records</TabsTrigger>
        </TabsList>
        <TabsContent value="schema">
          <EntityManifestGrid
            selected={search.entity ?? null}
            sheet={search.sheet}
            active={tabs.value === "schema"}
            onSelect={(selected) =>
              navigate({
                replace: true,
                search: (previous) => ({
                  ...previous,
                  entity: selected ?? undefined,
                }),
              })
            }
            onSheetChange={(next) =>
              navigate({
                search: (previous) => ({
                  ...previous,
                  sheet: next === "entities" ? undefined : next,
                }),
              })
            }
          />
        </TabsContent>
        <TabsContent value="records">
          {tabs.value === "records" && (
            <EntityRecordsTab
              search={recordsSearch}
              onChange={changeRecordsSearch}
            />
          )}
        </TabsContent>
      </Tabs>
    </Page>
  );
}
