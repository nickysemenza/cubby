import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";

/** Household members available for selection, by name. */
export function useMemberParties() {
  const { records } = useAllEntityRecords("ledgerParty", {
    filters: { kind: ["member"] },
    pagination: { pageIndex: 0, pageSize: 50 },
  });
  return records
    .map((party) => ({ id: party.id, name: party.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
