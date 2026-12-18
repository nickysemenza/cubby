import { getRouteApi } from "@tanstack/react-router";

import { SpendingWorkbench } from "~/domains/finance/ui/spending-workbench";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/finance/spending");

export function SpendingPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();

  return (
    <Page variant="list" deferredBody title="Spending" layout="full">
      <div className="mx-auto w-full max-w-6xl px-4 py-4 md:px-6">
        <SpendingWorkbench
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
