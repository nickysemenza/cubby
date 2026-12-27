import { purchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import {
  useQueryClient,
  useMutation,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { authAccountsQuery } from "~/domains/account/ui/account-queries";
import { useAccountSettingsGroups } from "~/domains/account/ui/account-settings";
import { AppearanceSettings } from "~/domains/account/ui/appearance-settings";
import { ChatGptPlanSettings } from "~/domains/account/ui/chatgpt-plan-card";
import { ParcelConnection } from "~/domains/account/ui/parcel-connection";
import { PurchaseImportAgentConnection } from "~/domains/account/ui/purchase-import-agent-connection";
import { ShopConnection } from "~/domains/account/ui/shop-connection";
import { BrowserCompanionSettings } from "~/domains/browser-companion/ui/browser-companion-settings";
import { CalendarConnectDialog } from "~/domains/calendar/ui/calendar-connect-dialog";
import { MailImportSettings } from "~/domains/email/ui/mail-import-card";
import { MaintenanceSettings } from "~/domains/maintenance/ui/maintenance-settings";
import { useEntityMetadata } from "~/entity/metadata";
import { Page } from "~/entity/page/page";
import { buildRecordComboboxItem } from "~/entity/picker/combobox-builders";
import { Picker } from "~/entity/picker/picker";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { authClient } from "~/lib/auth-client";
import { hasGmailReadonlyScope } from "~/lib/google-auth";
import {
  GMAIL_READONLY_SCOPE,
  GOOGLE_CALENDAR_READONLY_SCOPE,
} from "~/lib/google-auth-constants";
import { IndexedSections } from "~/ui/data-ink/table/indexed-sections";
import { RecordList } from "~/ui/domain/record-list";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { EmailIcon } from "~/ui/icons/email.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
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
  purchaseAgent?: z.infer<typeof purchaseAgentConnectionStatus>;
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
  purchaseAgent: z.infer<typeof purchaseAgentConnectionStatus> | undefined,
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

function GmailAccessSettings() {
  const queryClient = useQueryClient();
  const accounts = useQuery(authAccountsQuery);
  const googleAccount = accounts.data?.find(
    (account) => account.providerId === "google",
  );
  const connected = hasGmailReadonlyScope(googleAccount?.scopes);
  const [busy, setBusy] = useState(false);

  const connect = async () => {
    setBusy(true);
    const result = await authClient.linkSocial({
      provider: "google",
      callbackURL: "/settings/purchases#purchase-email",
      scopes: [GMAIL_READONLY_SCOPE, GOOGLE_CALENDAR_READONLY_SCOPE],
    });
    if (result.error) {
      showErrorToast(
        result.error,
        result.error.message || "Gmail could not be connected.",
      );
      setBusy(false);
    }
  };
  const disconnect = async () => {
    if (!googleAccount) return;
    setBusy(true);
    const result = await authClient.unlinkAccount({
      accountId: googleAccount.id,
    });
    if (result.error) {
      showErrorToast(
        result.error,
        result.error.message || "Gmail could not be disconnected.",
      );
    } else {
      toast.success("Google, Gmail, and Calendar disconnected");
      await Promise.all([
        accounts.refetch(),
        invalidateOperationTags(
          queryClient,
          rippleFor(["calendarGoogle", "calendarEvents"]),
        ),
      ]);
    }
    setBusy(false);
  };

  return (
    <div className="space-y-3">
      <Row align="start" justify="between" gap="md" className="max-md:flex-col">
        <Stack gap="tight">
          <p className="text-xs text-muted-foreground">
            {connected
              ? "Read-only Gmail and Google Calendar access are connected. Disconnecting stops both email matching and calendar sync."
              : googleAccount
                ? "Google is linked without Gmail access. Reconnect to restore order matching and calendar sync."
                : "Connect Google for read-only Gmail order matching and Google Calendar sync."}
          </p>
        </Stack>
        <Button
          type="button"
          variant={connected ? "outline" : "default"}
          disabled={busy || accounts.isLoading}
          onClick={() => void (connected ? disconnect() : connect())}
        >
          <EmailIcon className="size-4" />
          {busy
            ? "Working…"
            : connected
              ? "Disconnect Google & Gmail"
              : googleAccount
                ? "Reconnect Google & Gmail"
                : "Connect Google & Gmail"}
        </Button>
      </Row>
    </div>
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
