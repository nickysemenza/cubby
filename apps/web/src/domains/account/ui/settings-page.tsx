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

import { authAccountsQuery } from "~/domains/account/ui/account-queries";
import {
  useAccountSettingsGroups,
  useUnlinkGoogle,
} from "~/domains/account/ui/account-settings";
import { AppearanceSettings } from "~/domains/account/ui/appearance-settings";
import { ChatGptPlanSettings } from "~/domains/account/ui/chatgpt-plan-card";
import { ParcelConnection } from "~/domains/account/ui/parcel-connection";
import { PurchaseImportAgentConnection } from "~/domains/account/ui/purchase-import-agent-connection";
import { ShopConnection } from "~/domains/account/ui/shop-connection";
import { BrowserCompanionSettings } from "~/domains/browser-companion/ui/browser-companion-settings";
import { CalendarConnectDialog } from "~/domains/calendar/ui/calendar-connect-dialog";
import { useGrantGoogleCalendar } from "~/domains/calendar/ui/google-calendar-picker";
import { MailImportSettings } from "~/domains/email/ui/mail-import-card";
import { MaintenanceSettings } from "~/domains/maintenance/ui/maintenance-settings";
import { useEntityMetadata } from "~/entity/metadata";
import { Page } from "~/entity/page/page";
import { buildRecordComboboxItem } from "~/entity/picker/combobox-builders";
import { Picker } from "~/entity/picker/picker";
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

function SettingsPage({
  section,
  purchaseAgent,
}: {
  section: SettingsSection;
  purchaseAgent?: PurchaseAgentConnectionStatus;
}) {
  return (
    <Page variant="list" title={sectionTitles[section]} canvas>
      {section === "account" || section === "access" ? (
        <AccountSections section={section} />
      ) : (
        <IndexedSections groups={settingsGroups(section, purchaseAgent)} />
      )}
    </Page>
  );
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

export function GmailAccessSettings() {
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
