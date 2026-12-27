import { getRouteApi } from "@tanstack/react-router";

import { SearchPage } from "~/domains/search/ui/search-page";
import { Page } from "~/entity/page/page";

const route = getRouteApi("/_authenticated/search/");

export function SearchRoutePage() {
  const search = route.useSearch();
  return (
    <Page variant="list" title="Search">
      <SearchPage
        query={search.q}
        type={search.type ?? "all"}
        selected={search.selected}
      />
    </Page>
  );
}
