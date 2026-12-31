import {
  QueryClient,
  QueryClientContext,
  skipToken,
  useQuery,
} from "@tanstack/react-query";
import { useContext } from "react";

import type { OperationQueryKey } from "~/integrations/tanstack-query/operation-catalog";
import { useHydrated } from "~/lib/hooks/use-hydrated";

type MemberLoginUser = {
  id: string;
  name: string;
  email: string;
  image?: string | null;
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

/**
 * Cache-only key matching `ledgerParty.memberLogins.queryKey(null)`.
 * Declared as a typed key (instead of importing `ledgerParty.gen`) so shell
 * chrome and identity marks keep `finance.contract` out of the entry bundle.
 */
const MEMBER_LOGINS_QUERY_KEY: OperationQueryKey<null> = [
  "operation",
  "ledgerParty.memberLogins",
  { input: null },
];

/** Stands in when a component renders outside a QueryClientProvider. */
let detachedClient: QueryClient | undefined;
const getDetachedClient = () => (detachedClient ??= new QueryClient());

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

/**
 * Cache-only: the authenticated shell prefetches `ledgerParty.memberLogins`;
 * this never starts a request, so isolated tests and previews stay quiet. It
 * returns undefined until hydration, so server and first client markup match.
 */
function useCachedMemberIndex(): MemberIndex | undefined {
  const contextClient = useContext(QueryClientContext);
  const hydrated = useHydrated();
  const client = contextClient ?? getDetachedClient();
  const { data } = useQuery<MemberLogins, Error, MemberIndex>(
    {
      queryKey: MEMBER_LOGINS_QUERY_KEY,
      queryFn: skipToken,
      select: buildMemberIndex,
    },
    client,
  );
  return hydrated ? data : undefined;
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
}): { toneKey: string | null; name: string; image: string | null } {
  const index = useCachedMemberIndex();
  const user = index
    ? ((ledgerPartyId ? index.byShortcode.get(ledgerPartyId) : undefined) ??
      (userId ? index.byUserId.get(userId) : undefined) ??
      (email ? index.byEmail.get(email.toLowerCase()) : undefined))
    : undefined;
  const resolvedName =
    user?.name.trim() || name?.trim() || email?.trim() || "Member";
  // A login ID is only the right tone once the roster shows it has no party.
  const toneKey =
    ledgerPartyId ??
    (index ? (user?.ledgerParty?.shortcode ?? userId ?? email ?? null) : null);
  return { toneKey, name: resolvedName, image: user?.image ?? null };
}

/** Cache-only lookup of the `ledgerParty` shortcode a login represents. */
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

/**
 * The avatar tone key for a login: its party, or the login itself without one.
 * Undefined until the roster loads, so an avatar never flashes another tone.
 */
export function useAvatarToneLookup() {
  const rosterLoaded = useCachedMemberIndex() !== undefined;
  const lookupParty = useMemberToneLookup();
  return (user: { id?: string | null; email?: string | null }) =>
    rosterLoaded
      ? (lookupParty(user) ?? user.id ?? user.email ?? undefined)
      : undefined;
}

/** "Alex Rivera" → "Alex", for cells and filters with little room. */
export const firstNameOf = (fullName: string): string =>
  fullName.trim().split(/\s+/u)[0] || fullName;

export type CachedHouseholdMember = {
  shortcode: string;
  label: string;
  fullName: string;
  image: string | null;
};

/** Cache-only list of household members linked to a `ledgerParty`, sorted by name. */
export function useCachedHouseholdMembers(): CachedHouseholdMember[] {
  const index = useCachedMemberIndex();
  if (!index) return [];
  return [...index.byShortcode.entries()]
    .map(([shortcode, user]) => {
      const fullName =
        user.ledgerParty?.name?.trim() || user.name.trim() || user.email.trim();
      const label = firstNameOf(fullName);
      return { shortcode, label, fullName, image: user.image ?? null };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}
