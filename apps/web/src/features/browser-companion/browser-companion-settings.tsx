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

/**
 * Settings → Connections → Browser Companion: the member's connected Chrome
 * browsers and the defaults every browser reads.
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
  const { grants, settings } = overview.data;
  return (
    <Stack gap="lg">
      <Description size="xs" className="max-w-prose">
        The Cubby Capture extension works automatically across HTTPS sites: it
        shows what Cubby already knows, records order pages you open, saves
        products and recipes in one click, and lets Cubby investigate orders and
        accounts directly in Chrome. Each browser gets its own key, and you can
        revoke any of them here.
      </Description>
      <Section
        headingAs="h3"
        compact
        title="Connected browsers"
        count={liveGrants(grants).length}
      >
        <Stack gap="md">
          <ConnectedBrowserList grants={grants} />
          <ConnectBrowserForm />
        </Stack>
      </Section>
      <MemberDefaults settings={settings} />
    </Stack>
  );
}
