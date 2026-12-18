import { getRouteApi } from "@tanstack/react-router";

import { QualityPage } from "~/domains/system/ui/quality/quality-page";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/system/quality");

export function QualityRoutePage() {
  const navigate = route.useNavigate();
  const { view } = route.useSearch();
  return (
    <Page
      variant="list"
      deferredBody
      title="Data quality"
      layout="full"
      bodyGutter="standard"
    >
      <QualityPage
        view={view}
        onViewChange={(next) =>
          void navigate({
            search: (previous) => ({
              ...previous,
              view: next === "scorecard" ? undefined : next,
            }),
            replace: true,
          })
        }
      />
    </Page>
  );
}
