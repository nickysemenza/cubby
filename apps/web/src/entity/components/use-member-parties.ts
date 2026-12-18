import { useQuery } from "@tanstack/react-query";

import { entityListFor } from "~/entity/entity-list-query";

/** Household members available for selection, by name. */
export function useMemberParties() {
  const query = useQuery(
    entityListFor("ledgerParty").queryOptions({
      filters: {},
      pagination: { pageIndex: 0, pageSize: 50 },
    }),
  );
  return (query.data?.items ?? [])
    .filter((party) => party.kind === "member")
    .map((party) => ({ id: party.id, name: party.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
