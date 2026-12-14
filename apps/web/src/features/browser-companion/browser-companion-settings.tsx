import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/load-failure";
import { StatusText } from "~/ui/primitives/status-text";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  liveGrants,
  useBrowserCompanionOverview,
} from "./browser-companion-data";
import { ConnectBrowserForm, ConnectedBrowserList } from "./connected-browsers";
import { MemberDefaults } from "./member-defaults";
import { SignInHandoffList } from "./sign-in-handoffs";

/**
 * Settings → Connections → Browser Companion: the member's connected Chrome
 * browsers, the sign-ins background work is waiting on, and the defaults
 * every browser reads.
 */
export function BrowserCompanionSettings() {
  const overview = useBrowserCompanionOverview();
  if (overview.isError)
    return (
      <InlineLoadFailure
        error={overview.error}
        onRetry={() => void overview.refetch()}
      />
    );
  if (!overview.data)
    return <StatusText>Loading Browser Companion…</StatusText>;
  const { grants, vendorAccounts, handoffs, settings, builtInDeniedDomains } =
    overview.data;
  return (
    <Stack gap="lg">
      <Description size="xs" className="max-w-prose">
        The Cubby Capture extension works on any store you approve: it records
        order pages you open, finds orders Cubby is missing, and saves pages you
        clip. Each Chrome browser gets its own key, and you can revoke any of
        them here.
      </Description>
      <Section
        headingAs="h3"
        compact
        title="Connected browsers"
        count={liveGrants(grants).length}
      >
        <Stack gap="md">
          <ConnectedBrowserList grants={grants} policies={vendorAccounts} />
          <ConnectBrowserForm />
        </Stack>
      </Section>
      {handoffs.length > 0 ? (
        <Section
          headingAs="h3"
          compact
          title="Waiting for you"
          count={handoffs.length}
          caption="Background work for these stores is paused. Sign in or check the page, then resume."
        >
          <SignInHandoffList handoffs={handoffs} />
        </Section>
      ) : null}
      <MemberDefaults
        settings={settings}
        builtInDeniedDomains={builtInDeniedDomains}
      />
    </Stack>
  );
}
