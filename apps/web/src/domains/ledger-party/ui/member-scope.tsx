import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useMemo, useSyncExternalStore } from "react";

import { MemberAvatar } from "~/entity/components/member-avatar";
import { firstNameOf } from "~/entity/components/member-full-name";
import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { authClient } from "~/lib/auth-client";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { parseSeededUserId } from "~/lib/session-seed";
import { UnknownPersonValue } from "~/ui/domain/person-avatar";
import { Picker } from "~/ui/forms/picker";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { Badge } from "~/ui/primitives/badge";

const rootRoute = getRouteApi("__root__");

export type MemberView = "mine" | "both";

export interface MemberTarget {
  shortcode: LedgerPartyShortcode;
  name: string;
  email: string | null;
  userId: string | null;
  image: string | null;
  isSelf: boolean;
}

/** Named for Settings, where the choice began; renaming it would reset it. */
const STORAGE_KEY = "cubby:settings-member-view";
const listeners = new Set<() => void>();
let cachedView: MemberView = "mine";

function readStoredView(): MemberView {
  if (typeof window === "undefined") return "mine";
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "both"
      ? "both"
      : "mine";
  } catch {
    return cachedView;
  }
}

function subscribeView(listener: () => void) {
  listeners.add(listener);
  if (typeof window === "undefined") return () => listeners.delete(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) {
      cachedView = readStoredView();
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function setMemberView(next: MemberView) {
  cachedView = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // SILENT: storage unavailable (private mode or quota) — keep in-memory state.
    }
  }
  for (const listener of listeners) listener();
}

export function useMemberView(): [MemberView, (next: MemberView) => void] {
  const hydrated = useHydrated();
  const stored = useSyncExternalStore<MemberView>(
    subscribeView,
    readStoredView,
    () => "mine",
  );
  return [hydrated ? stored : "mine", setMemberView];
}

export function useHouseholdMembers(): {
  members: MemberTarget[];
  selfMember: MemberTarget | null;
  showToggle: boolean;
} {
  const hydrated = useHydrated();
  const { sessionSeed } = rootRoute.useRouteContext();
  const session = authClient.useSession();
  // The roster is usually cached before the client session resolves. Reading
  // who is signed in from the server's seed meanwhile keeps the other member's
  // rows from flashing for someone on Mine.
  const seededUserId = useMemo(
    () => parseSeededUserId(sessionSeed),
    [sessionSeed],
  );
  const currentUserId =
    session.data?.user?.id ?? (session.isPending ? seededUserId : null);
  const roster = useQuery({
    ...ledgerParty.memberLogins.queryOptions(null),
    // Pages render without a roster: nothing is hidden and no toggle shows.
    retry: false,
  });

  const members = useMemo<MemberTarget[]>(() => {
    const data = roster.data;
    // The server renders without the roster or session, so the first client
    // render must too, even when both are already cached.
    if (!hydrated || !data) return [];
    const userById = new Map(data.users.map((u) => [u.id, u]));
    const list: MemberTarget[] = data.parties.map((party) => {
      const authUser = party.userId
        ? (userById.get(party.userId) ?? null)
        : null;
      return {
        shortcode: party.shortcode,
        name: party.name,
        email: authUser?.email ?? null,
        userId: party.userId,
        image: authUser?.image ?? null,
        isSelf: currentUserId !== null && party.userId === currentUserId,
      };
    });
    list.sort(
      (a, b) =>
        Number(b.isSelf) - Number(a.isSelf) || a.name.localeCompare(b.name),
    );
    return list;
  }, [hydrated, roster.data, currentUserId]);

  const selfMember = members.find((m) => m.isSelf) ?? null;
  return {
    members,
    selfMember,
    // Require the signed-in user to be resolved and linked to a household
    // member before showing the toggle so own controls never flash as
    // another member's during initial session load.
    showToggle: selfMember !== null && members.length >= 2,
  };
}

export interface MemberScope {
  /** The stored choice. It has no effect while `showToggle` is false. */
  view: MemberView;
  setView: (next: MemberView) => void;
  members: MemberTarget[];
  selfMember: MemberTarget | null;
  showToggle: boolean;
  /** The members whose data is on screen, the signed-in one first. */
  shown: MemberTarget[];
  /** Whether data owned by this member shows. Data with no owner always does. */
  includes: (ledgerPartyId: LedgerPartyShortcode | null | undefined) => boolean;
  /** More than one member's data is on screen, so rows need their owner named. */
  isBoth: boolean;
}

/**
 * Whose data a page shows, from the stored Mine / Both members choice. Mine
 * hides rows only when `showToggle` is true: until the roster names the
 * signed-in member, nobody's data can be called someone else's.
 */
export function useMemberScope(): MemberScope {
  const [view, setView] = useMemberView();
  const { members, selfMember, showToggle } = useHouseholdMembers();
  return useMemo(() => {
    const only = showToggle && view === "mine" ? selfMember : null;
    const shown = only ? [only] : members;
    return {
      view,
      setView,
      members,
      selfMember,
      showToggle,
      shown,
      includes: (ledgerPartyId) =>
        ledgerPartyId == null ||
        only === null ||
        ledgerPartyId === only.shortcode,
      isBoth: shown.length > 1,
    };
  }, [view, setView, members, selfMember, showToggle]);
}

const VIEW_OPTIONS = [
  {
    value: "mine",
    label: "Mine",
    icon: <PersonIcon className="size-3.5" aria-hidden />,
  },
  {
    value: "both",
    label: "Both members",
    icon: <PeopleIcon className="size-3.5" aria-hidden />,
  },
] as const;

export function MemberViewToggle({
  view,
  onChange,
}: {
  view: MemberView;
  onChange: (next: MemberView) => void;
}) {
  return (
    <Picker
      mode="segmented"
      compact
      label="Whose data"
      options={VIEW_OPTIONS}
      value={view}
      onValueChange={(value) => {
        if (value === "mine" || value === "both") onChange(value);
      }}
    />
  );
}

/** Marks data or a setting the whole household shares. */
export function HouseholdTag() {
  return (
    <Badge variant="outline" size="sm">
      Household
    </Badge>
  );
}

/** A table cell naming the member a row belongs to: avatar and first name. */
export function MemberCell({
  ledgerPartyId,
  members,
}: {
  ledgerPartyId: LedgerPartyShortcode;
  members: readonly MemberTarget[];
}) {
  const member = members.find(({ shortcode }) => shortcode === ledgerPartyId);
  if (!member) return <UnknownPersonValue />;
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1"
      title={member.name}
    >
      <MemberAvatar
        ledgerPartyId={member.shortcode}
        userId={member.userId}
        email={member.email}
        name={member.name}
        image={member.image}
      />
      <span className="min-w-0 truncate">{firstNameOf(member.name)}</span>
    </span>
  );
}
