import { getRouteApi } from "@tanstack/react-router";

import { PointsSpendingView } from "~/domains/finance/ui/points-spending-view";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/finance/points");

export function PointsPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  return (
    <Page variant="list" title="Points" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <PointsSpendingView
          value={search}
          onChange={(next) => void navigate({ search: next, replace: true })}
        />
      </div>
    </Page>
  );
}
