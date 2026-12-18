import { getRouteApi } from "@tanstack/react-router";

import { PipelinesPage } from "~/domains/system/ui/pipelines-page";

const route = getRouteApi("/_authenticated/system/pipelines");

export function PipelinesRoutePage() {
  const search = route.useSearch();
  const { renderedAt } = route.useLoaderData();
  const navigate = route.useNavigate();
  return (
    <PipelinesPage
      search={search}
      renderedAt={renderedAt}
      onViewChange={(view) =>
        void navigate({
          // Each view owns its own filters; switching starts clean.
          search: view === "overview" ? {} : { view },
        })
      }
      onFocusChange={(focus) =>
        void navigate({
          replace: true,
          search: (previous) => ({
            ...previous,
            focus: focus ?? undefined,
          }),
        })
      }
    />
  );
}
