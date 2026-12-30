import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useId } from "react";

import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";
import { PersonAvatar } from "~/ui/domain/person-avatar";

export interface Person {
  id: LedgerPartyShortcode;
  name: string;
}

/** The people something can belong to: members, then guests. */
export function usePeople() {
  const roster = useAllEntityRecords("ledgerParty", {
    filters: { kind: ["member", "guest"] },
    pagination: { pageIndex: 0, pageSize: 50 },
  });
  const people: Person[] = [...roster.records]
    .sort((a, b) =>
      a.kind === b.kind
        ? a.name.localeCompare(b.name)
        : a.kind === "member"
          ? -1
          : 1,
    )
    .map((party) => ({ id: party.id, name: party.name }));
  return {
    query: {
      data: roster.isLoading ? undefined : roster.records,
      isError: roster.error != null,
      error: roster.error,
      refetch: roster.refetch,
    },
    people,
  };
}

/** One pick among people, with an avatar for each and none for Household. */
export function PersonChoices<Id extends string>({
  legend,
  options,
  value,
  onPick,
  avatarFor = () => true,
}: {
  legend: string;
  options: readonly { id: Id; name: string }[];
  value: Id | undefined;
  onPick: (option: { id: Id; name: string }) => void;
  avatarFor?: (id: Id) => boolean;
}) {
  const group = useId();
  return (
    <fieldset className="grid gap-0.5">
      <legend className="sr-only">{legend}</legend>
      {options.map((option) => (
        <label
          key={option.id}
          className="flex min-h-9 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-sm hover:bg-accent has-checked:bg-accent has-checked:font-medium has-focus-visible:outline-2 has-focus-visible:outline-ring pointer-coarse:min-h-11"
        >
          <input
            type="radio"
            name={group}
            value={option.id}
            checked={value === option.id}
            onChange={() => onPick(option)}
            className="size-4 shrink-0 accent-primary outline-none"
          />
          {avatarFor(option.id) ? (
            <PersonAvatar id={option.id} name={option.name} />
          ) : null}
          <span className="min-w-0 truncate">{option.name}</span>
        </label>
      ))}
    </fieldset>
  );
}
