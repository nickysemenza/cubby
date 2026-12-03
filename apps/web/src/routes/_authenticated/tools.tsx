import type { ToolGalleryGroupBy } from "@cubby/schemas/project";
import { GridFourIcon } from "@phosphor-icons/react/dist/csr/GridFour";
import { GridNineIcon } from "@phosphor-icons/react/dist/csr/GridNine";
import { LayoutIcon } from "@phosphor-icons/react/dist/csr/Layout";
import { TableIcon } from "@phosphor-icons/react/dist/csr/Table";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { useCallback, useState } from "react";

import { Page } from "~/entity/page/page";
import { ToolMatrixPage } from "~/features/project/tool-matrix-page";
import {
  ToolGalleryPage,
  type ToolGalleryPresentation,
  toolGalleryQueryOptions,
} from "~/features/tools/tool-gallery-page";
import {
  matrixSearchFromTools,
  type ToolMatrixSearch,
  toolsSearchSchema,
} from "~/features/tools/tool-search";
import { project } from "~/integrations/tanstack-query/generated/domains/project.gen";
import { pageTitle } from "~/lib/page-title";
import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";

type ToolsView = ToolGalleryPresentation | "usage";

const VIEW_OPTIONS: readonly (PickerOption & { value: ToolsView })[] = [
  { value: "cards", label: "Cards", icon: <GridFourIcon className="size-4" /> },
  {
    value: "compact",
    label: "Compact",
    icon: <GridNineIcon className="size-4" />,
  },
  { value: "flow", label: "Flow", icon: <LayoutIcon className="size-4" /> },
  { value: "usage", label: "Usage", icon: <TableIcon className="size-4" /> },
];

export const Route = createFileRoute("/_authenticated/tools")({
  validateSearch: toolsSearchSchema,
  search: {
    middlewares: [
      stripSearchParams({
        view: "gallery",
        galleryGroup: "location",
        floor: 100,
        usageGroup: "trade",
        page: 1,
      }),
    ],
  },
  loaderDeps: ({ search }) => ({
    view: search.view,
    q: search.q,
    galleryGroup: search.galleryGroup,
  }),
  // Starts the gallery's first page. Usage builds its filter chrome from its
  // own read and loads in the browser.
  loader: ({ context, deps }) => {
    if (deps.view === "usage") return;
    void context.queryClient.prefetchInfiniteQuery(
      toolGalleryQueryOptions(project.toolGallery, {
        query: deps.q ?? "",
        groupBy: deps.galleryGroup ?? "location",
      }),
    );
  },
  component: ToolsPage,
  head: () => ({ meta: [{ title: pageTitle("Tools") }] }),
});

function ToolsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const view = search.view ?? "gallery";
  const [presentation, setPresentation] =
    useState<ToolGalleryPresentation>("cards");

  const changeGalleryQuery = useCallback(
    (query: string | undefined) => {
      void navigate({
        search: (previous) => ({ ...previous, q: query, section: undefined }),
        replace: true,
      });
    },
    [navigate],
  );
  const changeGalleryGroup = useCallback(
    (galleryGroup: ToolGalleryGroupBy) => {
      void navigate({
        search: (previous) => ({
          ...previous,
          galleryGroup,
          section: undefined,
        }),
        replace: true,
      });
    },
    [navigate],
  );
  const changeGallerySection = useCallback(
    (section: string | undefined) => {
      void navigate({
        search: (previous) => ({ ...previous, section }),
        replace: true,
      });
    },
    [navigate],
  );
  const changeMatrixSearch = useCallback(
    (next: Partial<ToolMatrixSearch>) => {
      const { group, ...matrix } = next;
      void navigate({
        search: (previous) => {
          const updated = { ...previous, ...matrix };
          if (Object.hasOwn(next, "group")) updated.usageGroup = group;
          return updated;
        },
        replace: true,
      });
    },
    [navigate],
  );

  return (
    <Page
      variant="list"
      listChrome="workbench"
      title="Tools"
      eyebrow="House"
      layout="full"
      bodyGutter="none"
      workbenchControls={
        <Picker
          mode="segmented"
          label="Tools view"
          options={VIEW_OPTIONS}
          value={view === "gallery" ? presentation : "usage"}
          onValueChange={(value) => {
            const nextView = VIEW_OPTIONS.find(
              (option) => option.value === value,
            )?.value;
            if (!nextView) return;
            if (nextView !== "usage") setPresentation(nextView);
            void navigate({
              search: (previous) => ({
                ...previous,
                view: nextView === "usage" ? "usage" : "gallery",
              }),
              replace: true,
            });
          }}
          iconOnlyOnPhone
        />
      }
    >
      {view === "gallery" ? (
        <div className="px-2 py-3 md:px-6 md:py-4">
          <ToolGalleryPage
            presentation={presentation}
            query={search.q ?? ""}
            groupBy={search.galleryGroup ?? "location"}
            section={search.section}
            onQueryChange={changeGalleryQuery}
            onGroupByChange={changeGalleryGroup}
            onSectionChange={changeGallerySection}
          />
        </div>
      ) : (
        <ToolMatrixPage
          search={matrixSearchFromTools(search)}
          onSearchChange={changeMatrixSearch}
        />
      )}
    </Page>
  );
}
