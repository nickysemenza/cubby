import { useState } from "react";

import { UnlinkedMemberNotice } from "~/domains/account/ui/settings-member-scope";
import type { MemberTarget } from "~/domains/ledger-party/ui/member-scope";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  liveGrants,
  useBrowserCompanionOverview,
} from "./browser-companion-data";
import { useChromeBridgeStatus } from "./chrome-bridge";
import {
  BrowserInstallDetails,
  ConnectedBrowserList,
} from "./connected-browsers";

/**
 * Settings → Connections → Browser Companion: the member's connected Chrome
 * browsers.
 */
export function BrowserCompanionSettings({
  target,
  compact = false,
}: {
  target?: MemberTarget;
  compact?: boolean;
} = {}) {
  const isOther = Boolean(target && !target.isSelf);
  if (isOther && target && !target.userId) {
    return <UnlinkedMemberNotice member={target} />;
  }
  return <BrowserCompanionSettingsBody target={target} compact={compact} />;
}

function BrowserCompanionSettingsBody({
  target,
  compact,
}: {
  target?: MemberTarget;
  compact: boolean;
}) {
  const isOther = Boolean(target && !target.isSelf);
  const memberShortcode = isOther && target ? target.shortcode : undefined;
  const overview = useBrowserCompanionOverview(memberShortcode);
  const { status } = useChromeBridgeStatus();
  const [mountedAt] = useState(Date.now);
  const now = useDisplayNow() ?? mountedAt;
  if (!overview.data)
    return overview.isError ? (
      <QueryError query={overview} />
    ) : (
      <StatusText>Loading Browser Companion…</StatusText>
    );
  const { grants } = overview.data;
  return (
    <Stack gap="lg">
      {overview.isError ? (
        <QueryError query={overview} title="browser status refresh" />
      ) : null}
      {!compact ? (
        <Description size="xs" className="max-w-prose">
          The Cubby Capture extension works automatically whenever you are
          signed in to Cubby in Chrome: it shows what Cubby already knows,
          records order pages you open, saves products and recipes in one click,
          and lets Cubby investigate orders and accounts directly in Chrome. You
          can disable any browser installation below.
        </Description>
      ) : null}
      <Section
        headingAs="h3"
        compact
        title="Connected browsers"
        count={liveGrants(grants, now).length}
      >
        <Stack gap="md">
          <ConnectedBrowserList
            grants={grants}
            nowMs={now}
            currentGrantId={isOther ? null : (status?.grantId ?? null)}
            member={memberShortcode}
          />
          {!isOther ? (
            <BrowserInstallDetails compact={compact} status={status} />
          ) : null}
        </Stack>
      </Section>
    </Stack>
  );
}
