import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import { useContext } from "react";

import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";

type MemberLogins = {
  users: ReadonlyArray<{
    name: string;
    ledgerParty: { shortcode: string } | null;
  }>;
};

/** Stands in when a component renders outside a QueryClientProvider. */
let detachedClient: QueryClient | undefined;

function fullNameByShortcode(
  roster: MemberLogins,
): ReadonlyMap<string, string> {
  return new Map(
    roster.users.flatMap((user) =>
      user.ledgerParty && user.name.trim()
        ? [[user.ledgerParty.shortcode, user.name.trim()] as const]
        : [],
    ),
  );
}

/**
 * A member ledger party's login full name ("Alex Rivera"), else the party's own
 * short name. Ledger parties store first names, so initials read "AL" without it.
 *
 * Cache-only: the authenticated shell prefetches `ledgerParty.memberLogins`;
 * this never starts a request, so isolated tests and previews stay quiet. It
 * returns the fallback until hydration, so server and first client markup match.
 */
export function useMemberFullName(
  id: string | undefined,
  fallbackName: string | undefined,
): string | undefined {
  const contextClient = useContext(QueryClientContext);
  const hydrated = useHydrated();
  const client = contextClient ?? (detachedClient ??= new QueryClient());
  const { data } = useQuery(
    {
      ...ledgerParty.memberLogins.queryOptions(null),
      enabled: false,
      select: fullNameByShortcode,
    },
    client,
  );
  if (!id || !hydrated) return fallbackName;
  return data?.get(id) ?? fallbackName;
}
