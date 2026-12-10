import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import { useContext } from "react";

import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";

type MemberLoginUser = {
  id: string;
  name: string;
  email: string;
  ledgerParty: { shortcode: string; name?: string } | null;
};

type MemberLogins = {
  users: readonly MemberLoginUser[];
};

type MemberIndex = {
  byShortcode: ReadonlyMap<string, MemberLoginUser>;
  byUserId: ReadonlyMap<string, MemberLoginUser>;
  byEmail: ReadonlyMap<string, MemberLoginUser>;
};

/** Stands in when a component renders outside a QueryClientProvider. */
let detachedClient: QueryClient | undefined;

function buildMemberIndex(roster: MemberLogins): MemberIndex {
  const byShortcode = new Map<string, MemberLoginUser>();
  const byUserId = new Map<string, MemberLoginUser>();
  const byEmail = new Map<string, MemberLoginUser>();
  for (const user of roster.users) {
    byUserId.set(user.id, user);
    if (user.email) byEmail.set(user.email.toLowerCase(), user);
    if (user.ledgerParty) byShortcode.set(user.ledgerParty.shortcode, user);
  }
  return { byShortcode, byUserId, byEmail };
}

function useCachedMemberIndex(): MemberIndex | undefined {
  const contextClient = useContext(QueryClientContext);
  const hydrated = useHydrated();
  const client = contextClient ?? (detachedClient ??= new QueryClient());
  const { data } = useQuery(
    {
      ...ledgerParty.memberLogins.queryOptions(null),
      enabled: false,
      select: buildMemberIndex,
    },
    client,
  );
  return hydrated ? data : undefined;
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
  const index = useCachedMemberIndex();
  if (!id || !index) return fallbackName;
  const matched = index.byShortcode.get(id)?.name.trim();
  return matched || fallbackName;
}

/**
 * Resolve a household member's canonical avatar tone key (`ledgerParty`
 * shortcode when linked) and display name from any user or party reference.
 */
export function useMemberIdentity({
  ledgerPartyId,
  userId,
  email,
  name,
}: {
  ledgerPartyId?: string | null;
  userId?: string | null;
  email?: string | null;
  name?: string | null;
}): { toneKey: string; name: string } {
  const index = useCachedMemberIndex();
  const user = index
    ? ((ledgerPartyId ? index.byShortcode.get(ledgerPartyId) : undefined) ??
      (userId ? index.byUserId.get(userId) : undefined) ??
      (email ? index.byEmail.get(email.toLowerCase()) : undefined))
    : undefined;
  const resolvedName =
    user?.name.trim() || name?.trim() || email?.trim() || "Member";
  const toneKey =
    ledgerPartyId ??
    user?.ledgerParty?.shortcode ??
    userId ??
    email ??
    resolvedName;
  return { toneKey, name: resolvedName };
}

/** Cache-only lookup function for pure UI slots that resolve a user's avatar tone key. */
export function useMemberToneLookup() {
  const index = useCachedMemberIndex();
  return (user: { id?: string | null; email?: string | null }) => {
    if (!index) return undefined;
    const matched =
      (user.id ? index.byUserId.get(user.id) : undefined) ??
      (user.email ? index.byEmail.get(user.email.toLowerCase()) : undefined);
    return matched?.ledgerParty?.shortcode;
  };
}
