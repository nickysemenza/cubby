import { getRouteApi } from "@tanstack/react-router";

import { ExploreWorkbench } from "~/domains/plot/ui/explore-workbench";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/explore");

export function ExplorePage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();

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
