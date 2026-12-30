import type { PurchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import {
  useQueryClient,
  useMutation,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useMemo } from "react";
import { toast } from "sonner";

import {
  ConnectedAppsSettings,
  MemberApiKeySettings,
  MemberSessionSettings,
} from "~/domains/account/ui/account-access";
import { authAccountsQuery } from "~/domains/account/ui/account-queries";
import {
  ProfileSettings,
  SignInSettings,
  useAccountSettingsGroups,
  useUnlinkGoogle,
} from "~/domains/account/ui/account-settings";
import { AppearanceSettings } from "~/domains/account/ui/appearance-settings";
import { ChatGptPlanSettings } from "~/domains/account/ui/chatgpt-plan-card";
import { ParcelConnection } from "~/domains/account/ui/parcel-connection";
import { PurchaseImportAgentConnection } from "~/domains/account/ui/purchase-import-agent-connection";
import {
  type SettingsMemberTarget,
  SettingsMemberViewToggle,
  type SettingsSplitBand,
  SettingsSplitSections,
  UnlinkedMemberNotice,
  useSettingsHouseholdMembers,
  useSettingsMemberView,
} from "~/domains/account/ui/settings-member-scope";
import { ShopConnection } from "~/domains/account/ui/shop-connection";
import { BrowserCompanionSettings } from "~/domains/browser-companion/ui/browser-companion-settings";
import {
  CalendarConnectDialog,
  HouseholdCalendarFeedsDialog,
} from "~/domains/calendar/ui/calendar-connect-dialog";
import { useGrantGoogleCalendar } from "~/domains/calendar/ui/google-calendar-picker";
import {
  HouseholdHistoryCrawlSettings,
  MailImportSettings,
} from "~/domains/email/ui/mail-import-card";
import { MaintenanceSettings } from "~/domains/maintenance/ui/maintenance-settings";
import { useEntityMetadata } from "~/entity/metadata";
import { Page } from "~/entity/page/page";
import { buildRecordComboboxItem } from "~/entity/picker/combobox-builders";
import { Picker } from "~/entity/picker/picker";
import { account as accountOps } from "~/integrations/tanstack-query/generated/domains/account.gen";
import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import {
  hasGmailReadonlyScope,
  hasGoogleCalendarReadonlyScope,
} from "~/lib/google-auth";
import { IndexedSections } from "~/ui/data-ink/table/indexed-sections";
import { RecordList } from "~/ui/domain/record-list";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { EmailIcon } from "~/ui/icons/email.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { QuerySection } from "~/ui/primitives/query-section";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

type SettingsSection =
  | "account"
  | "access"
  | "appearance"
  | "connections"
  | "purchases"
  | "household"
  | "maintenance";

const sectionTitles: Record<SettingsSection, string> = {
  account: "Account",
  access: "Access",
  appearance: "Appearance",
  connections: "Connections",
  purchases: "Mail & purchases",
  household: "Household",
  maintenance: "Maintenance",
};

type MemberScopedSettingsSection =
  | "account"
  | "access"
  | "connections"
  | "purchases";

const isMemberScopedSection = (
  section: SettingsSection,
): section is MemberScopedSettingsSection =>
  section === "account" ||
  section === "access" ||
  section === "connections" ||
  section === "purchases";

export function SettingsPage({
  section,
  purchaseAgent,
}: {
  section: SettingsSection;
  purchaseAgent?: PurchaseAgentConnectionStatus;
}) {
  const memberScoped = isMemberScopedSection(section);
  const [memberView, setMemberView] = useSettingsMemberView();
  const { members, showToggle } = useSettingsHouseholdMembers();
  const splitActive = memberScoped && showToggle && memberView === "both";

  return (
    <Page
      variant="list"
      title={sectionTitles[section]}
      actions={
        memberScoped && showToggle ? (
          <SettingsMemberViewToggle
            view={memberView}
            onChange={setMemberView}
          />
        ) : undefined
      }
      canvas
    >
      {splitActive ? (
        <SettingsSplitSections
          members={members}
          bands={settingsSplitBands(section, purchaseAgent)}
        />
      ) : section === "account" || section === "access" ? (
        <AccountSections section={section} />
      ) : (
        <IndexedSections groups={settingsGroups(section, purchaseAgent)} />
      )}
    </Page>
  );
}

function settingsSplitBands(
  section: MemberScopedSettingsSection,
  purchaseAgent: PurchaseAgentConnectionStatus | undefined,
): SettingsSplitBand[] {
  switch (section) {
    case "account":
      return [
        {
          kind: "member",
          id: "profile",
          title: "Profile",
          renderMember: (member) => <ProfileSettings target={member} />,
        },
        {
          kind: "member",
          id: "sign-in",
          title: "Sign-in",
          description:
            "How each member proves it's them and their Google calendars.",
          renderMember: (member) => <SignInSettings target={member} compact />,
        },
      ];
    case "access":
      return [
        {
          kind: "member",
          id: "sessions",
          title: "Sessions",
          description: "Active browsers and apps.",
          renderMember: (member) => <MemberSessionSettings target={member} />,
        },
        {
          kind: "member",
          id: "connected-apps",
          title: "Connected apps",
          description: "Authorized OAuth MCP clients.",
          renderMember: (member) => <ConnectedAppsSettings target={member} />,
        },
        {
          kind: "member",
          id: "api-keys",
          title: "API keys",
          description: "Keys for scripts and the HTTP API.",
          renderMember: (member) => <MemberApiKeySettings target={member} />,
        },
      ];
    case "connections":
      return [
        {
          kind: "member",
          id: "calendar",
          title: "Calendar",
          description: "Editable CalDAV app password & Google calendars.",
          renderMember: (member) => (
            <CalendarConnectDialog target={member} includeFeeds={false} />
          ),
        },
        {
          kind: "member",
          id: "chatgpt",
          title: "ChatGPT plan",
          description:
            "Use each member's ChatGPT plan for OpenAI tasks before paid billing.",
          renderMember: (member) => (
            <ChatGptPlanSettings target={member} compact />
          ),
        },
        {
          kind: "member",
          id: "shop",
          title: "Shop",
          renderMember: (member) => <ShopConnection target={member} />,
        },
        {
          kind: "member",
          id: "parcel",
          title: "Parcel",
          renderMember: (member) => <ParcelConnection target={member} />,
        },
        {
          kind: "member",
          id: "browser-companion",
          title: "Browser Companion",
          description: "Connected Chrome browsers.",
          renderMember: (member) => (
            <BrowserCompanionSettings target={member} compact />
          ),
        },
        {
          kind: "shared",
          id: "calendar-feeds",
          title: "Calendar feeds",
          content: <HouseholdCalendarFeedsDialog />,
        },
      ];
    case "purchases":
      return [
        {
          kind: "member",
          id: "purchase-email",
          title: "Purchase email",
          renderMember: (member) => <GmailAccessSettings target={member} />,
        },
        {
          kind: "member",
          id: "mail-import",
          title: "Mail import",
          renderMember: (member) => (
            <MailImportSettings
              target={member}
              showHistoryCrawl={false}
              showFooterLinks={false}
            />
          ),
        },
        {
          kind: "member",
          id: "purchase-agent",
          title: "Purchase and photo import agent",
          renderMember: (member) => (
            <PurchaseImportAgentConnection
              feedback={purchaseAgent}
              target={member}
              compact
            />
          ),
        },
        {
          kind: "shared",
          id: "history-crawl",
          title: "History crawl",
          content: <HouseholdHistoryCrawlSettings />,
        },
      ];
  }
}

function AccountSections({ section }: { section: "account" | "access" }) {
  const groups = useAccountSettingsGroups(section);
  return <IndexedSections groups={groups} />;
}

function settingsGroups(
  section: Exclude<SettingsSection, "account" | "access">,
  purchaseAgent: PurchaseAgentConnectionStatus | undefined,
) {
  switch (section) {
    case "appearance":
      return [
        {
          id: "detail-group-browser",
          title: "This browser",
          sections: [
            {
              id: "appearance",
              title: "Appearance",
              description: "Light, dark, or follow this device's setting.",
              content: <AppearanceSettings />,
            },
          ],
        },
      ];
    case "connections":
      return [
        {
          id: "detail-group-connections",
          title: "Connections",
          sections: [
            {
              id: "calendar",
              title: "Calendar",
              description:
                "Set up editable Calendar access or read-only subscriptions.",
              content: <CalendarConnectDialog />,
            },
            {
              id: "chatgpt",
              title: "ChatGPT plan",
              content: <ChatGptPlanSettings />,
            },
            { id: "shop", title: "Shop", content: <ShopConnection /> },
            { id: "parcel", title: "Parcel", content: <ParcelConnection /> },
            {
              id: "browser-companion",
              title: "Browser Companion",
              description:
                "Connected Chrome browsers, approved stores and capture defaults.",
              content: <BrowserCompanionSettings />,
            },
          ],
        },
      ];
    case "purchases":
      return [
        {
          id: "detail-group-purchases",
          title: "Mail & purchases",
          sections: [
            {
              id: "purchase-email",
              title: "Purchase email",
              content: <GmailAccessSettings />,
            },
            {
              id: "mail-import",
              title: "Mail import",
              content: <MailImportSettings />,
            },
            {
              id: "purchase-agent",
              title: "Purchase and photo import agent",
              content: (
                <PurchaseImportAgentConnection feedback={purchaseAgent} />
              ),
            },
          ],
        },
      ];
    case "household":
      return [
        {
          id: "detail-group-household",
          title: "Household access",
          sections: [
            {
              id: "member-logins",
              title: "Member logins",
              content: <MemberLoginsSettings />,
            },
          ],
        },
      ];
    case "maintenance":
      return [
        {
          id: "detail-group-maintenance",
          title: "Maintenance",
          sections: [
            {
              id: "maintenance",
              title: "Work and maintenance",
              content: <MaintenanceSettings />,
            },
          ],
        },
      ];
  }
}

function MemberLoginsSettings() {
  return (
    <div className="space-y-3">
      <Description size="xs">
        Link each signed-in account to the household member it represents.
      </Description>
      <QuerySection
        title="Member logins"
        fallback={
          <RecordList
            aria-label="Member logins"
            state={{ status: "pending", rows: 2 }}
          />
        }
      >
        <MemberLogins />
      </QuerySection>
    </div>
  );
}

function MemberLogins() {
  const { data: roster } = useSuspenseQuery(
    ledgerParty.memberLogins.queryOptions(null),
  );
  const update = useMutation(
    ledgerParty.setMemberLogin.mutationOptions({
      onSuccess: () => toast.success("Member login updated"),
      // No local onError: the global MutationCache toasts unhandled mutation
      // failures with the raw diagnostics (root-provider.tsx), and nothing
      // here renders `update.error` inline.
    }),
  );

  return roster.users.length ? (
    <Stack gap="sm">
      {roster.users.map((authUser) => (
        <div
          key={authUser.id}
          className="grid gap-2 border-b border-border pb-3 last:border-0 last:pb-0 md:grid-cols-[minmax(0,1fr)_minmax(12rem,0.8fr)] md:items-center"
        >
          <div className="min-w-0">
            <div className="truncate text-sm font-medium">{authUser.name}</div>
            <div className="truncate text-sm text-muted-foreground">
              {authUser.email}
            </div>
          </div>
          <MemberLoginPicker
            userId={authUser.id}
            userName={authUser.name}
            value={authUser.ledgerParty?.shortcode ?? ""}
            parties={roster.parties}
            disabled={update.isPending}
            onChange={(ledgerParty) =>
              update.mutate({ userId: authUser.id, ledgerParty })
            }
          />
        </div>
      ))}
    </Stack>
  ) : (
    <StatusText>No Better Auth users exist yet.</StatusText>
  );
}

function MemberLoginPicker({
  userId,
  userName,
  value,
  parties,
  disabled,
  onChange,
}: {
  userId: string;
  userName: string;
  value: string;
  parties: readonly {
    shortcode: string;
    name: string;
    userId: string | null;
  }[];
  disabled: boolean;
  onChange: (ledgerParty: string | null) => void;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("ledgerParty");
  // "" is the unlinked sentinel: not a ledger-party code, so the record
  // picker holds it as-is.
  const items = useMemo(
    (): ComboboxItem[] => [
      { id: "", name: "Not linked" },
      ...parties.map((party) => {
        const item = buildRecordComboboxItem(queryClient, "ledgerParty", {
          id: party.shortcode,
          name: party.name,
        });
        return party.userId !== null && party.userId !== userId
          ? {
              ...item,
              presentation: {
                ...item.presentation,
                disabledReason: "Linked to another login",
              },
            }
          : item;
      }),
    ],
    [parties, userId, queryClient],
  );
  return (
    <Picker
      mode="choose"
      label={`Ledger party for ${userName}`}
      entity="ledgerParty"
      items={items}
      value={items.find((item) => item.id === value) ?? null}
      disabled={disabled}
      setValue={(next) => onChange(next?.id || null)}
    />
  );
}

export function GmailAccessSettings({
  target,
}: {
  target?: SettingsMemberTarget;
} = {}) {
  if (target && !target.isSelf) {
    return <OtherMemberGmailAccessSettings target={target} />;
  }
  return <SelfGmailAccessSettings />;
}

function OtherMemberGmailAccessSettings({
  target,
}: {
  target: SettingsMemberTarget;
}) {
  const details = useQuery({
    ...accountOps.memberSettings.queryOptions({ member: target.shortcode }),
    enabled: target.userId !== null,
  });
  if (!target.userId) return <UnlinkedMemberNotice member={target} />;
  if (details.isError) {
    return (
      <QueryError query={details} title={`${target.name}'s Google access`} />
    );
  }
  if (details.isPending) {
    return <StatusText>Loading Google access…</StatusText>;
  }
  const google = details.data.google;
  return (
    <Stack gap="xs">
      <p className="text-xs text-muted-foreground">
        {google
          ? `Read-only Gmail ${google.gmail ? "connected" : "access not granted"}. Google Calendar ${google.calendar ? "connected" : "access not granted"}.`
          : `Google is not connected for ${target.name}.`}
      </p>
      {(!google || !google.gmail || !google.calendar) && (
        <StatusText>
          Sign in as {target.name} to connect Google or grant OAuth scopes.
        </StatusText>
      )}
    </Stack>
  );
}

function SelfGmailAccessSettings() {
  const accounts = useQuery(authAccountsQuery);
  const googleAccount = accounts.data?.find(
    (account) => account.providerId === "google",
  );
  const gmail = hasGmailReadonlyScope(googleAccount?.scopes);
  const calendar = hasGoogleCalendarReadonlyScope(googleAccount?.scopes);
  const grant = useGrantGoogleCalendar("/settings/purchases#purchase-email");
  const unlink = useUnlinkGoogle();
  const busy = grant.isPending || unlink.isPending;

  if (accounts.isError) {
    return <QueryError query={accounts} title="Google access" />;
  }
  if (accounts.isPending) {
    return <StatusText>Loading Google access…</StatusText>;
  }

  return (
    <Row align="start" justify="between" gap="md" className="max-md:flex-col">
      <p className="text-xs text-muted-foreground">
        {googleAccount
          ? `Read-only Gmail ${gmail ? "connected" : "access not granted"}. Google Calendar ${calendar ? "connected" : "access not granted"}.`
          : "Connect Google for read-only Gmail order matching and Google Calendar sync."}
      </p>
      <div className="flex flex-wrap gap-2">
        {(!gmail || !calendar) && (
          <Button type="button" disabled={busy} onClick={() => grant.mutate()}>
            <EmailIcon className="size-4" />
            {grant.isPending
              ? "Opening Google…"
              : gmail
                ? "Grant Calendar access"
                : calendar
                  ? "Grant Gmail access"
                  : "Connect Google & Gmail"}
          </Button>
        )}
        {googleAccount && (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => unlink.mutate(googleAccount.id)}
          >
            {unlink.isPending ? "Disconnecting…" : "Disconnect Google"}
          </Button>
        )}
      </div>
    </Row>
  );
}

export function SettingsAccessPage() {
  return <SettingsPage section="access" />;
}
export function SettingsAccountPage() {
  return <SettingsPage section="account" />;
}
export function SettingsAppearancePage() {
  return <SettingsPage section="appearance" />;
}
export function SettingsConnectionsPage() {
  return <SettingsPage section="connections" />;
}
export function SettingsHouseholdPage() {
  return <SettingsPage section="household" />;
}
export function SettingsMaintenancePage() {
  return <SettingsPage section="maintenance" />;
}

const purchasesSettingsRoute = getRouteApi(
  "/_authenticated/settings_/purchases",
);

export function SettingsPurchasesPage() {
  const { purchaseAgent } = purchasesSettingsRoute.useSearch();
  return <SettingsPage section="purchases" purchaseAgent={purchaseAgent} />;
}
