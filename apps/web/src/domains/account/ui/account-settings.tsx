import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import {
  ApiKeySettings,
  ConnectedAppsSettings,
  NewApiKeyAction,
  SessionSettings,
} from "~/domains/account/ui/account-access";
import {
  authAccountsQuery,
  authApiKeysQuery,
  authSessionsQuery,
  unwrapAuth,
} from "~/domains/account/ui/account-queries";
import { UnlinkedMemberNotice } from "~/domains/account/ui/settings-member-scope";
import {
  GoogleCalendarPicker,
  useGrantGoogleCalendar,
} from "~/domains/calendar/ui/google-calendar-picker";
import type { MemberTarget } from "~/domains/ledger-party/ui/member-scope";
import { MemberAvatar } from "~/entity/components/member-avatar";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { account as accountOps } from "~/integrations/tanstack-query/generated/domains/account.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { authClient } from "~/lib/auth-client";
import {
  hasGmailReadonlyScope,
  hasGoogleCalendarReadonlyScope,
} from "~/lib/google-auth";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { DesktopIcon } from "~/ui/icons/desktop.gen";
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { KeyIcon } from "~/ui/icons/key.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { SecurityIcon } from "~/ui/icons/security.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { StatusText } from "~/ui/primitives/status-text";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";

/**
 * The signed-in member's own identity and access, as the leading groups of
 * Settings: profile, sign-in methods, sessions, connected apps and API keys.
 */
export function useAccountSettingsGroups(section: "account" | "access") {
  const sessions = useQuery({
    ...authSessionsQuery,
    enabled: section === "access",
  });
  const apiKeys = useQuery({
    ...authApiKeysQuery,
    enabled: section === "access",
  });
  if (section === "account") {
    return [
      {
        id: "detail-group-identity",
        title: "Your account",
        sections: [
          {
            id: "profile",
            title: "Profile",
            icon: PersonIcon,
            content: <ProfileSettings />,
          },
          {
            id: "sign-in",
            title: "Sign-in",
            icon: SecurityIcon,
            description: "How you prove it's you.",
            content: <SignInSettings />,
          },
        ],
      },
    ];
  }
  return [
    {
      id: "detail-group-access",
      title: "Access",
      sections: [
        {
          id: "sessions",
          title: "Sessions",
          icon: DesktopIcon,
          description: "Browsers and apps signed in as you.",
          count: sessions.data?.length,
          digest: sessions.data
            ? `${sessions.data.length} signed in`
            : undefined,
          content: <SessionSettings sessions={sessions} />,
        },
        {
          id: "connected-apps",
          title: "Connected apps",
          icon: IntegrationIcon,
          description:
            "MCP clients you authorized over OAuth. Revoking ends their tokens at once; they can reconnect by signing in again.",
          content: <ConnectedAppsSettings />,
        },
        {
          id: "api-keys",
          title: "API keys",
          icon: KeyIcon,
          description:
            "Keys for scripts and the HTTP API. Each key acts as you.",
          count: apiKeys.data?.length,
          digest: apiKeys.data
            ? `${apiKeys.data.length} ${apiKeys.data.length === 1 ? "key" : "keys"}`
            : undefined,
          overflowVisible: true,
          headerAction: (
            <NewApiKeyAction
              onCreated={async () => {
                await apiKeys.refetch();
              }}
            />
          ),
          content: <ApiKeySettings apiKeys={apiKeys} />,
        },
      ],
    },
  ];
}

export function ProfileSettings({
  target,
}: {
  target?: MemberTarget;
} = {}) {
  if (target && !target.isSelf) {
    return <OtherMemberProfileSettings target={target} />;
  }
  return <SelfProfileSettings />;
}

function ProfileForm({
  ledgerPartyId,
  userId,
  email,
  initialName,
  image,
  nameId,
  emailId,
  emailDescription,
  autoComplete,
  gap,
  draft,
  onDraftChange,
  isPending,
  onSave,
}: {
  ledgerPartyId?: string;
  userId: string;
  email: string;
  initialName: string;
  image?: string | null;
  nameId: string;
  emailId: string;
  emailDescription?: string;
  autoComplete?: string;
  gap: "md" | "lg";
  draft: string | null;
  onDraftChange: (value: string) => void;
  isPending: boolean;
  onSave: (name: string) => void;
}) {
  const name = draft ?? initialName;
  const dirty = draft !== null && draft.trim() !== initialName;

  return (
    <Row align="start" gap={gap} className="max-md:flex-col">
      <MemberAvatar
        ledgerPartyId={ledgerPartyId}
        userId={userId}
        email={email}
        name={initialName || email}
        image={image}
        size="lg"
      />
      <form
        className="grid w-full max-w-md gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && name.trim() && !isPending) onSave(name);
        }}
      >
        <FormFieldGroup label="Name" htmlFor={nameId}>
          <Row gap="sm">
            <Input
              id={nameId}
              value={name}
              autoComplete={autoComplete}
              onChange={(event) => onDraftChange(event.target.value)}
            />
            {dirty ? (
              <Button type="submit" disabled={isPending || !name.trim()}>
                {isPending ? "Saving…" : "Save"}
              </Button>
            ) : null}
          </Row>
        </FormFieldGroup>
        <FormFieldGroup
          label="Email"
          htmlFor={emailId}
          description={emailDescription}
        >
          <Input id={emailId} value={email} readOnly disabled />
        </FormFieldGroup>
      </form>
    </Row>
  );
}

function SelfProfileSettings() {
  const session = authClient.useSession();
  const user = session.data?.user;
  const [draft, setDraft] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (next: string) =>
      unwrapAuth(authClient.updateUser({ name: next.trim() })),
    onSuccess: async (_result, submitted) => {
      await session.refetch();
      setDraft((current) => (current === submitted ? null : current));
      toast.success("Name updated");
    },
  });

  if (!user) return null;
  return (
    <ProfileForm
      userId={user.id}
      email={user.email}
      initialName={user.name ?? ""}
      image={user.image}
      nameId="account-name"
      emailId="account-email"
      emailDescription="Your avatar comes from your Google account."
      autoComplete="name"
      gap="lg"
      draft={draft}
      onDraftChange={setDraft}
      isPending={save.isPending}
      onSave={(next) => save.mutate(next)}
    />
  );
}

function OtherMemberProfileSettings({ target }: { target: MemberTarget }) {
  const details = useQuery({
    ...accountOps.memberSettings.queryOptions({ member: target.shortcode }),
    enabled: target.userId !== null,
  });
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation(
    accountOps.updateProfileName.mutationOptions({
      onSuccess: (_result, variables) => {
        setDraft((current) =>
          current?.trim() === variables.name ? null : current,
        );
        toast.success(`Updated ${target.name}'s name`);
      },
    }),
  );

  if (!target.userId) return <UnlinkedMemberNotice member={target} />;
  if (details.isError) {
    return (
      <QueryError
        query={details}
        title={`${target.name}'s profile could not be loaded`}
      />
    );
  }
  if (details.isPending) {
    return <StatusText>Loading {target.name}'s profile…</StatusText>;
  }
  const profile = details.data.profile;

  return (
    <ProfileForm
      ledgerPartyId={target.shortcode}
      userId={profile.userId}
      email={profile.email}
      initialName={profile.name}
      image={profile.image}
      nameId={`account-name-${target.shortcode}`}
      emailId={`account-email-${target.shortcode}`}
      gap="md"
      draft={draft}
      onDraftChange={setDraft}
      isPending={save.isPending}
      onSave={(next) =>
        save.mutate({ member: target.shortcode, name: next.trim() })
      }
    />
  );
}

export function SignInSettings({
  target,
  compact = false,
}: {
  target?: MemberTarget;
  compact?: boolean;
} = {}) {
  if (target && !target.isSelf) {
    return <OtherMemberSignInSettings target={target} compact={compact} />;
  }
  return <SelfSignInSettings target={target} compact={compact} />;
}

function SelfSignInSettings({
  target,
  compact,
}: {
  target?: MemberTarget;
  compact: boolean;
}) {
  const accounts = useQuery(authAccountsQuery);
  if (accounts.isError)
    return (
      <QueryError
        query={accounts}
        title="Sign-in methods could not be loaded"
      />
    );
  const credential = accounts.data?.find(
    (account) => account.providerId === "credential",
  );
  const google = accounts.data?.find(
    (account) => account.providerId === "google",
  );
  const headingId = target
    ? `settings-google-calendars-${target.shortcode}`
    : "settings-google-calendars";
  return (
    <div className="space-y-4">
      <RecordList
        aria-label="Sign-in methods"
        state={accounts.isPending ? { status: "pending", rows: 2 } : undefined}
      >
        <PasswordRow hasPassword={credential !== undefined} />
        <GoogleRow
          accountId={google?.id}
          linkedAt={google?.createdAt}
          gmail={hasGmailReadonlyScope(google?.scopes)}
          calendarAccess={hasGoogleCalendarReadonlyScope(google?.scopes)}
        />
      </RecordList>
      {accounts.isSuccess && (
        <section aria-labelledby={headingId}>
          <h3 id={headingId} className="mb-2 text-sm font-semibold">
            Google calendars
          </h3>
          <GoogleCalendarPicker
            callbackURL="/settings/account#sign-in"
            showGrant={false}
            compact={compact}
            member={target?.shortcode}
          />
        </section>
      )}
    </div>
  );
}

function OtherMemberSignInSettings({
  target,
  compact,
}: {
  target: MemberTarget;
  compact: boolean;
}) {
  const details = useQuery({
    ...accountOps.memberSettings.queryOptions({ member: target.shortcode }),
    enabled: target.userId !== null,
  });
  if (!target.userId) return <UnlinkedMemberNotice member={target} />;
  if (details.isError) {
    return (
      <QueryError
        query={details}
        title={`${target.name}'s sign-in methods could not be loaded`}
      />
    );
  }
  const headingId = `settings-google-calendars-${target.shortcode}`;
  const google = details.data?.google ?? null;

  return (
    <div className="space-y-4">
      <RecordList
        aria-label={`${target.name}'s sign-in methods`}
        state={details.isPending ? { status: "pending", rows: 2 } : undefined}
      >
        <RecordRow
          leading={<KeyIcon aria-hidden className="size-4" />}
          primary={<span className="font-medium">Password</span>}
          secondary={
            details.data?.hasPassword
              ? `Email and password sign-in is set up. Only ${target.name} can change their password.`
              : `No password set; ${target.name} signs in with Google.`
          }
        />
        <RecordRow
          leading={<GoogleMark />}
          primary={<span className="font-medium">Google</span>}
          secondary={
            google ? (
              <>
                Gmail {google.gmail ? "connected" : "access not granted"} ·
                Calendar {google.calendar ? "connected" : "access not granted"}
                {" · since "}
                <DateDisplay timestamp={google.createdAt} />
                {(!google.gmail || !google.calendar) && (
                  <span className="mt-1 block">
                    Sign in as {target.name} to grant additional Google scopes.
                  </span>
                )}
              </>
            ) : (
              `Not linked. Sign in as ${target.name} to connect Google.`
            )
          }
        />
      </RecordList>
      {details.isSuccess && (
        <section aria-labelledby={headingId}>
          <h3 id={headingId} className="mb-2 text-sm font-semibold">
            Google calendars
          </h3>
          <GoogleCalendarPicker
            callbackURL="/settings/account#sign-in"
            showGrant={false}
            compact={compact}
            member={target.shortcode}
            memberName={target.name}
          />
        </section>
      )}
    </div>
  );
}

function PasswordRow({ hasPassword }: { hasPassword: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <RecordRow
        leading={<KeyIcon aria-hidden className="size-4" />}
        primary={<span className="font-medium">Password</span>}
        secondary={
          hasPassword
            ? "Email and password sign-in is set up."
            : "No password set; you sign in with Google."
        }
        actions={
          hasPassword ? (
            <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
              Change
            </Button>
          ) : null
        }
      />
      <ChangePasswordDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

const MIN_PASSWORD_LENGTH = 8;

function ChangePasswordDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const change = useMutation({
    mutationFn: () =>
      unwrapAuth(
        authClient.changePassword({
          currentPassword: current,
          newPassword: next,
        }),
      ),
    onSuccess: () => {
      toast.success("Password changed");
      close(false);
    },
  });
  const close = (nextOpen: boolean) => {
    if (!nextOpen) {
      setCurrent("");
      setNext("");
      change.reset();
    }
    onOpenChange(nextOpen);
  };
  const tooShort = next.length > 0 && next.length < MIN_PASSWORD_LENGTH;

  return (
    <Overlay
      open={open}
      onOpenChange={close}
      title="Change password"
      description="Other sessions stay signed in; revoke them under Sessions."
      error={change.error ? getErrorMessage(change.error) : undefined}
      primary={{
        label: "Change password",
        pendingLabel: "Changing…",
        form: "change-password-form",
        pending: change.isPending,
        disabled: !current || next.length < MIN_PASSWORD_LENGTH,
      }}
    >
      <form
        id="change-password-form"
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          change.mutate();
        }}
      >
        <FormFieldGroup label="Current password" htmlFor="current-password">
          <Input
            id="current-password"
            type="password"
            autoComplete="current-password"
            required
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
          />
        </FormFieldGroup>
        <FormFieldGroup
          label="New password"
          htmlFor="new-password"
          invalid={tooShort}
          description={`At least ${MIN_PASSWORD_LENGTH} characters.`}
        >
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            aria-invalid={tooShort || undefined}
            value={next}
            onChange={(event) => setNext(event.target.value)}
          />
        </FormFieldGroup>
      </form>
    </Overlay>
  );
}

export function useUnlinkGoogle(onUnlinked?: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      unwrapAuth(authClient.unlinkAccount({ accountId: id })),
    onSuccess: async () => {
      onUnlinked?.();
      toast.success("Google unlinked");
      // Unlinking drops the account's calendars and their events.
      await Promise.all([
        queryClient.refetchQueries({ queryKey: authAccountsQuery.queryKey }),
        invalidateOperationTags(
          queryClient,
          rippleFor(["calendarGoogle", "calendarEvents"]),
        ),
      ]);
    },
    onError: (error) => showErrorToast(error, "Could not unlink Google"),
  });
}

function GoogleRow({
  accountId,
  linkedAt,
  gmail,
  calendarAccess,
}: {
  accountId: string | undefined;
  linkedAt: Date | undefined;
  gmail: boolean;
  calendarAccess: boolean;
}) {
  const linked = accountId !== undefined;
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const link = useGrantGoogleCalendar("/settings/account#sign-in");
  const unlink = useUnlinkGoogle(() => setConfirmUnlink(false));

  return (
    <>
      <RecordRow
        leading={<GoogleMark />}
        primary={<span className="font-medium">Google</span>}
        secondary={
          linked ? (
            <>
              Gmail {gmail ? "connected" : "access not granted"} · Calendar{" "}
              {calendarAccess ? "connected" : "access not granted"}
              {linkedAt ? (
                <>
                  {" · since "}
                  <DateDisplay timestamp={linkedAt} />
                </>
              ) : null}
            </>
          ) : (
            "Not linked"
          )
        }
        actions={
          linked ? (
            <div className="flex flex-wrap justify-end gap-1.5">
              {!calendarAccess && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={link.isPending}
                  onClick={() => link.mutate()}
                >
                  {link.isPending ? "Opening Google…" : "Grant Calendar access"}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirmUnlink(true)}
              >
                Unlink
              </Button>
            </div>
          ) : (
            <Button
              size="sm"
              disabled={link.isPending}
              onClick={() => link.mutate()}
            >
              {link.isPending ? "Opening Google…" : "Link"}
            </Button>
          )
        }
      />
      <ConfirmDialog
        irreversible={false}
        title="Unlink Google?"
        description="You can no longer sign in with Google, and Gmail order discovery and Google Calendar sync stop until you link it again."
        action="Unlink"
        pendingAction="Unlinking…"
        pending={unlink.isPending}
        open={confirmUnlink}
        onOpenChange={setConfirmUnlink}
        onConfirm={() => accountId && unlink.mutate(accountId)}
      />
    </>
  );
}

function GoogleMark() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-4">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.1A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.1V7.06H2.18A11 11 0 0 0 1 12c0 1.78.43 3.45 1.18 4.94l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15A10.95 10.95 0 0 0 12 1 11 11 0 0 0 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52Z"
      />
    </svg>
  );
}
