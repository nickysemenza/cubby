import { Link, useLocation } from "@tanstack/react-router";
import { type CSSProperties, type ReactNode, useEffect, useRef } from "react";

import {
  HouseholdTag,
  type MemberTarget,
} from "~/domains/ledger-party/ui/member-scope";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { landOn } from "~/ui/data-ink/table/indexed-sections";
import { Badge } from "~/ui/primitives/badge";
import { StatusText } from "~/ui/primitives/status-text";

import "./settings-split.css";

export function UnlinkedMemberNotice({ member }: { member: MemberTarget }) {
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
  renderMember: (member: MemberTarget) => ReactNode;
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

function MemberHeading({ member }: { member: MemberTarget }) {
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
  members: readonly MemberTarget[];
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
                    <HouseholdTag />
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
