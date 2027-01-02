import { getRouteApi } from "@tanstack/react-router";

import {
  ExploreWorkbench,
  type ExploreWorkbenchSlots,
} from "~/domains/plot/ui/explore-workbench";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/explore");

export function ExplorePage({
  slots,
}: {
  /** Optional ROOT-mounted extension slots (formula builder, event bands, pivot, reports). */
  slots?: ExploreWorkbenchSlots;
} = {}) {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  return (
    <Page variant="list" title="Explore" layout="full" bodyGutter="standard">
      <div className="mx-auto w-full max-w-[90rem] pt-4 pb-4 md:pt-0">
        <ExploreWorkbench
          search={search}
          slots={slots}
          onSearchChange={(next, options) =>
            void navigate({
              search: next,
              replace: options?.replace ?? false,
            })
          }
        />
      </div>
    </Page>
  );
}
