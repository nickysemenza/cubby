import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";

import { MemberAvatar } from "~/entity/components/member-avatar";
import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { authClient } from "~/lib/auth-client";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { landOn } from "~/ui/data-ink/table/indexed-sections";
import { Picker } from "~/ui/forms/picker";
import { PeopleIcon } from "~/ui/icons/people.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { Badge } from "~/ui/primitives/badge";
import { StatusText } from "~/ui/primitives/status-text";

import "./settings-split.css";

export type SettingsMemberView = "mine" | "both";

export interface SettingsMemberTarget {
  shortcode: LedgerPartyShortcode;
  name: string;
  email: string | null;
  userId: string | null;
  image: string | null;
  isSelf: boolean;
}

const STORAGE_KEY = "cubby:settings-member-view";
const listeners = new Set<() => void>();
let cachedView: SettingsMemberView = "mine";

function readStoredView(): SettingsMemberView {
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

function setSettingsMemberView(next: SettingsMemberView) {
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

export function useSettingsMemberView(): [
  SettingsMemberView,
  (next: SettingsMemberView) => void,
] {
  const hydrated = useHydrated();
  const stored = useSyncExternalStore<SettingsMemberView>(
    subscribeView,
    readStoredView,
    () => "mine",
  );
  return [hydrated ? stored : "mine", setSettingsMemberView];
}

export function useSettingsHouseholdMembers(): {
  members: SettingsMemberTarget[];
  selfMember: SettingsMemberTarget | null;
  showToggle: boolean;
} {
  const session = authClient.useSession();
  const currentUserId = session.data?.user?.id ?? null;
  const roster = useQuery({
    ...ledgerParty.memberLogins.queryOptions(null),
    // Settings pages render even when a synthetic test only mocks auth + one domain.
    retry: false,
  });

  const members = useMemo<SettingsMemberTarget[]>(() => {
    const data = roster.data;
    if (!data) return [];
    const userById = new Map(data.users.map((u) => [u.id, u]));
    const list: SettingsMemberTarget[] = data.parties.map((party) => {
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
  }, [roster.data, currentUserId]);

  const selfMember = members.find((m) => m.isSelf) ?? null;
  return {
    members,
    selfMember,
    // Require the signed-in user to be resolved and linked to a household
    // member before showing the split toggle so own controls never flash as
    // another member's during initial session load.
    showToggle: selfMember !== null && members.length >= 2,
  };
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

export function SettingsMemberViewToggle({
  view,
  onChange,
}: {
  view: SettingsMemberView;
  onChange: (next: SettingsMemberView) => void;
}) {
  return (
    <Picker
      mode="segmented"
      compact
      label="Settings member view"
      options={VIEW_OPTIONS}
      value={view}
      onValueChange={(value) => {
        if (value === "mine" || value === "both") onChange(value);
      }}
    />
  );
}

export function UnlinkedMemberNotice({
  member,
}: {
  member: SettingsMemberTarget;
}) {
  return (
    <StatusText>
      {member.name} is not linked to a login yet.{" "}
      <Link
        to="/settings/household"
        className="text-link underline underline-offset-2"
      >
        Link under Household
      </Link>
      .
    </StatusText>
  );
}

interface SettingsSplitMemberBand {
  kind: "member";
  id: string;
  title: string;
  description?: ReactNode;
  renderMember: (member: SettingsMemberTarget) => ReactNode;
}

interface SettingsSplitSharedBand {
  kind: "shared";
  id: string;
  title: string;
  description?: ReactNode;
  content: ReactNode;
}

export type SettingsSplitBand =
  | SettingsSplitMemberBand
  | SettingsSplitSharedBand;

function MemberHeading({ member }: { member: SettingsMemberTarget }) {
  return (
    <>
      <MemberAvatar
        ledgerPartyId={member.shortcode}
        userId={member.userId ?? undefined}
        email={member.email ?? undefined}
        name={member.name}
        image={member.image}
        size="default"
      />
      <span className="truncate text-sm font-semibold text-foreground-strong">
        {member.name}
      </span>
      {member.isSelf ? (
        <Badge variant="secondary" size="sm">
          You
        </Badge>
      ) : (
        <Badge variant="outline" size="sm">
          Editable
        </Badge>
      )}
    </>
  );
}

/**
 * Row-Aligned Split layout for Settings: sticky member header bar over equal
 * columns so each per-member band aligns horizontally across household members,
 * while household-wide bands span full width underneath.
 */
export function SettingsSplitSections({
  members,
  bands,
}: {
  members: readonly SettingsMemberTarget[];
  bands: readonly SettingsSplitBand[];
}) {
  const root = useRef<HTMLDivElement>(null);
  const hydrated = useHydrated();
  const hash = useLocation({ select: (location) => location.hash });

  useEffect(() => {
    if (!hydrated || !hash) return;
    const target = document.getElementById(hash.replace(/^#/u, ""));
    if (target && root.current?.contains(target)) landOn(target);
  }, [hydrated, hash]);

  const splitStyle = {
    "--split-member-count": String(members.length),
  } as CSSProperties;

  return (
    <div ref={root} className="min-w-0">
      <div className="settings-split-sheet" style={splitStyle}>
        <div className="settings-split-header" role="presentation">
          <span className="text-xs font-medium text-muted-foreground">
            Setting
          </span>
          {members.map((member) => (
            <div
              key={member.shortcode}
              className="settings-split-header-member"
            >
              <MemberHeading member={member} />
            </div>
          ))}
        </div>

        {bands.map((band) => {
          const titleId = `${band.id}-title`;
          if (band.kind === "shared") {
            return (
              <section
                key={band.id}
                id={band.id}
                tabIndex={-1}
                aria-labelledby={titleId}
                className="settings-split-shared"
              >
                <header className="settings-split-gutter">
                  <h2 id={titleId} className="record-band-title">
                    {band.title}
                  </h2>
                  <div className="mt-1">
                    <Badge variant="outline" size="sm">
                      Household
                    </Badge>
                  </div>
                </header>
                <div className="settings-split-shared-body">
                  {band.description != null ? (
                    <p className="record-band-caption">{band.description}</p>
                  ) : null}
                  {band.content}
                </div>
              </section>
            );
          }

          return (
            <section
              key={band.id}
              id={band.id}
              tabIndex={-1}
              aria-labelledby={titleId}
              className="settings-split-band"
            >
              <header className="settings-split-gutter">
                <h2 id={titleId} className="record-band-title">
                  {band.title}
                </h2>
                {band.description != null ? (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {band.description}
                  </p>
                ) : null}
              </header>
              <div className="settings-split-cells">
                {members.map((member) => (
                  <fieldset
                    key={member.shortcode}
                    className="settings-split-cell m-0 min-w-0 border-0 p-0"
                    data-settings-member={member.shortcode}
                  >
                    <legend className="sr-only">{member.name}</legend>
                    <div className="settings-split-cell-member">
                      <MemberHeading member={member} />
                    </div>
                    {band.renderMember(member)}
                  </fieldset>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
