import { getRouteApi } from "@tanstack/react-router";

import { QualityPage } from "~/domains/system/ui/quality/quality-page";
import {
  isRetiredQualityView,
  type QualityView,
} from "~/domains/system/ui/quality/quality-search";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/system/quality");

export function QualityRoutePage() {
  const navigate = route.useNavigate();
  const { view } = route.useSearch();
  const activeView: QualityView =
    view && !isRetiredQualityView(view) ? view : "integrity";
  return (
    <Page
      variant="list"
      deferredBody
      title="Data quality"
      layout="full"
      bodyGutter="standard"
    >
      <QualityPage
        view={activeView}
        onViewChange={(next) =>
          void navigate({
            search: { view: next === "integrity" ? undefined : next },
            replace: true,
          })
        }
      />
    </Page>
  );
}
