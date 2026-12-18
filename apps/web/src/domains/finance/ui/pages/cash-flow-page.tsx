import { getRouteApi, useNavigate } from "@tanstack/react-router";

import { CashFlowView } from "~/domains/finance/ui/cash-flow-view";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/finance/cash-flow");

export function CashFlowPage() {
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/finance/cash-flow" });
  return (
    <Page variant="list" title="Cash flow" layout="full">
      <CashFlowView
        search={search}
        onSearchChange={(next) =>
          void navigate({
            search: (prev) => ({ ...prev, ...next }),
            replace: true,
          })
        }
      />
    </Page>
  );
}
