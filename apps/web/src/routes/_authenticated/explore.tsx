import { createFileRoute } from "@tanstack/react-router";

import { exploreSearchSchema } from "~/domains/plot/ui/explore-search";
import { ExploreWorkbench } from "~/domains/plot/ui/explore-workbench";
import { Page } from "~/entity/page/page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/explore")({
  validateSearch: (raw) => exploreSearchSchema.parse(raw),
  component: ExplorePage,
  head: () => ({ meta: [{ title: pageTitle("Explore") }] }),
});

function ExplorePage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <Page variant="list" title="Explore" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <ExploreWorkbench
          search={search}
          onSearchChange={(next) =>
            void navigate({
              search: next,
              replace: true,
            })
          }
        />
      </div>
    </Page>
  );
}
