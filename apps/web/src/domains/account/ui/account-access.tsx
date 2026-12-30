import type { ConnectedApp } from "@cubby/schemas/oauth";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  type UseQueryResult,
  useMutation,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { type ElementType, useState } from "react";
import { toast } from "sonner";

import {
  API_KEY_CONFIG_ID,
  authApiKeysQuery,
  authSessionsQuery,
  unwrapAuth,
} from "~/domains/account/ui/account-queries";
import {
  type SettingsMemberTarget,
  UnlinkedMemberNotice,
} from "~/domains/account/ui/settings-member-scope";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { account as accountOps } from "~/integrations/tanstack-query/generated/domains/account.gen";
import { oauth } from "~/integrations/tanstack-query/generated/domains/oauth.gen";
import { authClient } from "~/lib/auth-client";
import { copyTextWithToast } from "~/lib/clipboard";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { useSectionCount } from "~/ui/data-ink/table/indexed-sections";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { DesktopIcon } from "~/ui/icons/desktop.gen";
import { IntegrationIcon } from "~/ui/icons/integration.gen";
import { KeyIcon } from "~/ui/icons/key.gen";
import { MobileIcon } from "~/ui/icons/mobile.gen";
import { TerminalIcon } from "~/ui/icons/terminal.gen";
import { UnknownIcon } from "~/ui/icons/unknown.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { DialogTrigger } from "~/ui/primitives/dialog";
import { Input } from "~/ui/primitives/input";
import { QuerySection } from "~/ui/primitives/query-section";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  compactIpAddress,
  describeSessionClient,
  type SessionClient,
} from "./session-client";

type Session = NonNullable<
  Awaited<ReturnType<typeof authClient.listSessions>>["data"]
>[number];
type ApiKey = {
  id: string;
  name?: string | null;
  start?: string | null;
  prefix?: string | null;
  createdAt: Date | string;
  lastRequest?: Date | string | null;
  expiresAt?: Date | string | null;
};

const CLIENT_ICONS = {
  phone: MobileIcon,
  computer: DesktopIcon,
  terminal: TerminalIcon,
  unknown: UnknownIcon,
} satisfies Record<SessionClient["kind"], ElementType>;

function listState(query: UseQueryResult<unknown>, title: string) {
  if (query.isPending) return { status: "pending" as const };
  if (query.isError)
    return {
      status: "error" as const,
      error: query.error,
      title,
      onRetry: () => void query.refetch(),
    };
  return { status: "success" as const };
}

export function SessionSettings({
  sessions,
}: {
  sessions: UseQueryResult<Session[]>;
}) {
  const currentId = authClient.useSession().data?.session.id;
  const [confirmOthers, setConfirmOthers] = useState(false);

  const revoke = useMutation({
    mutationFn: (token: string) =>
      unwrapAuth(authClient.revokeSession({ token })),
    onSuccess: async () => {
      toast.success("Session revoked");
      await sessions.refetch();
    },
  });
  const revokeOthers = useMutation({
    mutationFn: () => unwrapAuth(authClient.revokeOtherSessions()),
    onSuccess: async () => {
      setConfirmOthers(false);
      toast.success("Signed out everywhere else");
      await sessions.refetch();
    },
  });

  const rows = [...(sessions.data ?? [])].sort(
    (a, b) =>
      Number(b.id === currentId) - Number(a.id === currentId) ||
      new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
  const others = rows.filter((session) => session.id !== currentId).length;

  return (
    <Stack gap="sm">
      <RecordList
        aria-label="Sessions"
        state={listState(sessions, "Sessions could not be loaded")}
        columns={[
          { id: "active", label: "Last active" },
          { id: "signed-in", label: "Signed in" },
          { id: "expires", label: "Expires" },
        ]}
        empty="No active sessions."
      >
        {rows.map((session) => {
          const client = describeSessionClient(session.userAgent);
          const Icon = CLIENT_ICONS[client.kind];
          const current = session.id === currentId;
          return (
            <RecordRow
              key={session.id}
              // An IPv6 address outruns the evidence column; it wraps whole
              // rather than clipping to its first groups.
              clip={false}
              leading={<Icon aria-hidden className="size-4" />}
              primary={
                <span
                  className="truncate font-medium"
                  title={session.userAgent ?? undefined}
                >
                  {client.label}
                </span>
              }
              secondary={
                <Row gap="xs" align="center" wrap>
                  {current ? (
                    <Badge variant="positive">This browser</Badge>
                  ) : null}
                  <span className="min-w-0 font-mono break-all tabular-nums">
                    {compactIpAddress(session.ipAddress) ?? "No IP recorded"}
                  </span>
                </Row>
              }
              facts={[
                {
                  id: "active",
                  label: "Last active",
                  value: <DateDisplay timestamp={session.updatedAt} />,
                },
                {
                  id: "signed-in",
                  label: "Signed in",
                  value: <DateDisplay timestamp={session.createdAt} />,
                },
                {
                  id: "expires",
                  label: "Expires",
                  value: <DateDisplay timestamp={session.expiresAt} />,
                },
              ]}
              actions={
                current ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void authClient.signOut()}
                  >
                    Sign out
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={
                      revoke.isPending && revoke.variables === session.token
                    }
                    onClick={() => revoke.mutate(session.token)}
                  >
                    Revoke
                  </Button>
                )
              }
            />
          );
        })}
      </RecordList>
      {others > 0 ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setConfirmOthers(true)}
          >
            Sign out all other sessions
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        irreversible
        title={`Sign out ${others} other ${others === 1 ? "session" : "sessions"}?`}
        description="Every browser and app except this one is signed out at once and must sign in again. Connected apps and API keys are not affected."
        action="Sign out others"
        pendingAction="Signing out…"
        pending={revokeOthers.isPending}
        open={confirmOthers}
        onOpenChange={setConfirmOthers}
        onConfirm={() => revokeOthers.mutate()}
      />
    </Stack>
  );
}

function hostOf(uri: string | null) {
  if (!uri) return null;
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}

export function MemberSessionSettings({
  target,
}: {
  target: SettingsMemberTarget;
}) {
  if (target.isSelf) {
    return <SelfMemberSessionSettings />;
  }
  if (!target.userId) return <UnlinkedMemberNotice member={target} />;
  return <OtherMemberSessionSettings target={target} />;
}

function SelfMemberSessionSettings() {
  const sessions = useQuery(authSessionsQuery);
  return <SessionSettings sessions={sessions} />;
}

function OtherMemberSessionSettings({
  target,
}: {
  target: SettingsMemberTarget;
}) {
  const sessions = useQuery(
    accountOps.listSessions.queryOptions({ member: target.shortcode }),
  );
  const [confirmAll, setConfirmAll] = useState(false);

  const revoke = useMutation(
    accountOps.revokeSession.mutationOptions({
      onSuccess: async () => {
        toast.success(`Revoked session for ${target.name}`);
        await sessions.refetch();
      },
    }),
  );
  const revokeAll = useMutation(
    accountOps.revokeOtherSessions.mutationOptions({
      onSuccess: async () => {
        setConfirmAll(false);
        toast.success(`Signed ${target.name} out everywhere`);
        await sessions.refetch();
      },
    }),
  );

  const rows = sessions.data ?? [];
  return (
    <Stack gap="sm">
      <RecordList
        aria-label={`${target.name}'s sessions`}
        state={listState(
          sessions,
          `${target.name}'s sessions could not be loaded`,
        )}
        columns={[
          { id: "active", label: "Last active" },
          { id: "signed-in", label: "Signed in" },
          { id: "expires", label: "Expires" },
        ]}
        empty={`No active sessions for ${target.name}.`}
      >
        {rows.map((session) => {
          const client = describeSessionClient(session.userAgent);
          const Icon = CLIENT_ICONS[client.kind];
          return (
            <RecordRow
              key={session.id}
              clip={false}
              leading={<Icon aria-hidden className="size-4" />}
              primary={
                <span
                  className="truncate font-medium"
                  title={session.userAgent ?? undefined}
                >
                  {client.label}
                </span>
              }
              secondary={
                <span className="min-w-0 font-mono break-all tabular-nums">
                  {compactIpAddress(session.ipAddress) ?? "No IP recorded"}
                </span>
              }
              facts={[
                {
                  id: "active",
                  label: "Last active",
                  value: <DateDisplay timestamp={session.updatedAt} />,
                },
                {
                  id: "signed-in",
                  label: "Signed in",
                  value: <DateDisplay timestamp={session.createdAt} />,
                },
                {
                  id: "expires",
                  label: "Expires",
                  value: <DateDisplay timestamp={session.expiresAt} />,
                },
              ]}
              actions={
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    revoke.isPending &&
                    revoke.variables?.sessionId === session.id
                  }
                  onClick={() =>
                    revoke.mutate({
                      member: target.shortcode,
                      sessionId: session.id,
                    })
                  }
                >
                  Revoke
                </Button>
              }
            />
          );
        })}
      </RecordList>
      {rows.length > 1 ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setConfirmAll(true)}
          >
            Sign out all sessions
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        irreversible
        title={`Sign ${target.name} out of ${rows.length} sessions?`}
        description={`Every browser and app signed in as ${target.name} will be signed out and must sign in again. Connected apps and API keys are not affected.`}
        action="Sign out all"
        pendingAction="Signing out…"
        pending={revokeAll.isPending}
        open={confirmAll}
        onOpenChange={setConfirmAll}
        onConfirm={() => revokeAll.mutate({ member: target.shortcode })}
      />
    </Stack>
  );
}

export function ConnectedAppsSettings({
  target,
}: {
  target?: SettingsMemberTarget;
} = {}) {
  if (target && !target.isSelf && !target.userId) {
    return <UnlinkedMemberNotice member={target} />;
  }
  return (
    <QuerySection
      title="Connected apps"
      fallback={
        <RecordList aria-label="Connected apps" state={{ status: "pending" }} />
      }
    >
      <ConnectedAppsList target={target} />
    </QuerySection>
  );
}

function ConnectedAppsList({ target }: { target?: SettingsMemberTarget }) {
  const memberParam =
    target && !target.isSelf ? { member: target.shortcode } : null;
  const { data: apps } = useSuspenseQuery(
    oauth.listConnectedApps.queryOptions(memberParam),
  );
  useSectionCount(target ? undefined : apps.length);
  const [pending, setPending] = useState<ConnectedApp | null>(null);
  const revoke = useActionMutation({
    mutationFn: oauth.revokeConnectedApp.mutationOptions,
    success:
      target && !target.isSelf
        ? `Revoked access for ${target.name}`
        : "Access revoked",
    onSuccess: () => setPending(null),
  });

  return (
    <Stack gap="sm">
      <RecordList
        aria-label={
          target && !target.isSelf
            ? `${target.name}'s connected apps`
            : "Connected apps"
        }
        columns={[
          { id: "granted", label: "Granted" },
          { id: "active", label: "Last active" },
          { id: "tokens", label: "Tokens" },
        ]}
        empty={
          <>
            Nothing connected. Add Cubby as a connector in Claude or any MCP
            client pointing at <code>/api/mcp</code> to authorize one.
          </>
        }
      >
        {apps.map((app) => (
          <RecordRow
            key={app.consentId}
            leading={<IntegrationIcon aria-hidden className="size-4" />}
            primary={
              <span className="truncate font-medium" title={app.clientId}>
                {app.name ?? app.clientId}
              </span>
            }
            secondary={
              <Row gap="xs" wrap align="center">
                {hostOf(app.uri) ? <span>{hostOf(app.uri)}</span> : null}
                {app.scopes.map((scope) => (
                  <Badge key={scope} variant="secondary">
                    {scope}
                  </Badge>
                ))}
              </Row>
            }
            facts={[
              {
                id: "granted",
                label: "Granted",
                value: app.grantedAt ? (
                  <DateDisplay timestamp={app.grantedAt} />
                ) : (
                  "—"
                ),
              },
              {
                id: "active",
                label: "Last active",
                value: app.lastActiveAt ? (
                  <DateDisplay timestamp={app.lastActiveAt} />
                ) : (
                  "—"
                ),
              },
              {
                id: "tokens",
                label: "Tokens",
                value: app.activeTokens,
                className: "font-mono tabular-nums",
              },
            ]}
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPending(app)}
              >
                Revoke
              </Button>
            }
          />
        ))}
      </RecordList>
      <ConfirmDialog
        irreversible
        title={`Revoke ${pending?.name ?? pending?.clientId ?? "app"}?`}
        description="Its access and refresh tokens are revoked immediately and it loses access to your data. Reconnecting requires signing in and granting consent again."
        action="Revoke"
        pendingAction="Revoking…"
        pending={revoke.isPending}
        open={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        onConfirm={() =>
          pending &&
          revoke.mutate({
            consentId: pending.consentId,
            ...(target && !target.isSelf ? { member: target.shortcode } : {}),
          })
        }
      />
    </Stack>
  );
}

export function ApiKeySettings({
  apiKeys,
}: {
  apiKeys: UseQueryResult<ApiKey[]>;
}) {
  const [pendingDelete, setPendingDelete] = useState<ApiKey | null>(null);
  const remove = useMutation({
    mutationFn: (keyId: string) =>
      unwrapAuth(
        authClient.apiKey.delete({ keyId, configId: API_KEY_CONFIG_ID }),
      ),
    onSuccess: async () => {
      setPendingDelete(null);
      toast.success("API key deleted");
      await apiKeys.refetch();
    },
  });

  return (
    <Stack gap="sm">
      <RecordList
        aria-label="API keys"
        state={listState(apiKeys, "API keys could not be loaded")}
        columns={[
          { id: "created", label: "Created" },
          { id: "used", label: "Last used" },
          { id: "expires", label: "Expires" },
        ]}
        empty="No API keys."
      >
        {(apiKeys.data ?? []).map((key) => (
          <RecordRow
            key={key.id}
            leading={<KeyIcon aria-hidden className="size-4" />}
            primary={
              <span className="truncate font-medium">
                {key.name ?? "Unnamed key"}
              </span>
            }
            secondary={
              <span className="font-mono">
                {key.start ?? key.prefix ?? ""}…
              </span>
            }
            facts={[
              {
                id: "created",
                label: "Created",
                value: <DateDisplay timestamp={key.createdAt} />,
              },
              {
                id: "used",
                label: "Last used",
                value: key.lastRequest ? (
                  <DateDisplay timestamp={key.lastRequest} />
                ) : (
                  "Never"
                ),
              },
              {
                id: "expires",
                label: "Expires",
                value: key.expiresAt ? (
                  <DateDisplay timestamp={key.expiresAt} />
                ) : (
                  "Never"
                ),
              },
            ]}
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPendingDelete(key)}
              >
                Delete
              </Button>
            }
          />
        ))}
      </RecordList>
      <ConfirmDialog
        irreversible
        title={`Delete ${pendingDelete?.name ?? "this key"}?`}
        description="Scripts using this key stop working immediately. This cannot be undone."
        action="Delete"
        pendingAction="Deleting…"
        pending={remove.isPending}
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        onConfirm={() => pendingDelete && remove.mutate(pendingDelete.id)}
      />
    </Stack>
  );
}

export function MemberApiKeySettings({
  target,
}: {
  target: SettingsMemberTarget;
}) {
  if (target.isSelf) {
    return <SelfMemberApiKeySettings />;
  }
  if (!target.userId) return <UnlinkedMemberNotice member={target} />;
  return <OtherMemberApiKeySettings target={target} />;
}

function SelfMemberApiKeySettings() {
  const apiKeys = useQuery(authApiKeysQuery);
  return (
    <Stack gap="sm">
      <Row justify="end">
        <NewApiKeyAction
          onCreated={async () => {
            await apiKeys.refetch();
          }}
        />
      </Row>
      <ApiKeySettings apiKeys={apiKeys} />
    </Stack>
  );
}

function OtherMemberApiKeySettings({
  target,
}: {
  target: SettingsMemberTarget;
}) {
  const apiKeys = useQuery(
    accountOps.listApiKeys.queryOptions({ member: target.shortcode }),
  );
  const [pendingDelete, setPendingDelete] = useState<ApiKey | null>(null);
  const remove = useMutation(
    accountOps.deleteApiKey.mutationOptions({
      onSuccess: async () => {
        setPendingDelete(null);
        toast.success(`Deleted API key for ${target.name}`);
        await apiKeys.refetch();
      },
    }),
  );

  return (
    <Stack gap="sm">
      <Row justify="end">
        <NewApiKeyAction
          target={target}
          onCreated={async () => {
            await apiKeys.refetch();
          }}
        />
      </Row>
      <RecordList
        aria-label={`${target.name}'s API keys`}
        state={listState(
          apiKeys,
          `${target.name}'s API keys could not be loaded`,
        )}
        columns={[
          { id: "created", label: "Created" },
          { id: "used", label: "Last used" },
          { id: "expires", label: "Expires" },
        ]}
        empty={`No API keys for ${target.name}.`}
      >
        {(apiKeys.data ?? []).map((key) => (
          <RecordRow
            key={key.id}
            leading={<KeyIcon aria-hidden className="size-4" />}
            primary={
              <span className="truncate font-medium">
                {key.name ?? "Unnamed key"}
              </span>
            }
            secondary={
              <span className="font-mono">
                {key.start ?? key.prefix ?? ""}…
              </span>
            }
            facts={[
              {
                id: "created",
                label: "Created",
                value: <DateDisplay timestamp={key.createdAt} />,
              },
              {
                id: "used",
                label: "Last used",
                value: key.lastRequest ? (
                  <DateDisplay timestamp={key.lastRequest} />
                ) : (
                  "Never"
                ),
              },
              {
                id: "expires",
                label: "Expires",
                value: key.expiresAt ? (
                  <DateDisplay timestamp={key.expiresAt} />
                ) : (
                  "Never"
                ),
              },
            ]}
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={() => setPendingDelete(key)}
              >
                Delete
              </Button>
            }
          />
        ))}
      </RecordList>
      <ConfirmDialog
        irreversible
        title={`Delete ${pendingDelete?.name ?? "this key"}?`}
        description={`Scripts using ${target.name}'s key stop working immediately. This cannot be undone.`}
        action="Delete"
        pendingAction="Deleting…"
        pending={remove.isPending}
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        onConfirm={() =>
          pendingDelete &&
          remove.mutate({
            member: target.shortcode,
            keyId: pendingDelete.id,
          })
        }
      />
    </Stack>
  );
}

export function NewApiKeyAction({
  onCreated,
  target,
}: {
  onCreated: () => Promise<void>;
  target?: SettingsMemberTarget;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const isOther = Boolean(target && !target.isSelf);
  const createSelf = useMutation({
    mutationFn: () =>
      unwrapAuth(
        authClient.apiKey.create({
          name: name.trim(),
          configId: API_KEY_CONFIG_ID,
        }),
      ),
    onSuccess: () => onCreated(),
  });
  const createOther = useMutation(
    accountOps.createApiKey.mutationOptions({
      onSuccess: () => onCreated(),
    }),
  );
  const secret = isOther ? createOther.data?.key : createSelf.data?.key;
  const isPending = isOther ? createOther.isPending : createSelf.isPending;
  const error = isOther ? createOther.error : createSelf.error;
  const formId = target
    ? `create-api-key-form-${target.shortcode}`
    : "create-api-key-form";
  const inputId = target ? `api-key-name-${target.shortcode}` : "api-key-name";
  const close = (next: boolean) => {
    if (!next) {
      setName("");
      createSelf.reset();
      createOther.reset();
    }
    setOpen(next);
  };
  const trigger = (
    <DialogTrigger render={<Button variant="outline" size="sm" />}>
      New API key
    </DialogTrigger>
  );

  if (secret)
    return (
      <Overlay
        open={open}
        onOpenChange={close}
        trigger={trigger}
        title={
          isOther && target
            ? `Copy ${target.name}'s new key`
            : "Copy your new key"
        }
        description="This is the only time the full key is shown. Store it somewhere safe."
        cancelLabel="Done"
      >
        <Row gap="sm">
          <Input
            aria-label="New API key"
            readOnly
            value={secret}
            className="font-mono"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            variant="outline"
            onClick={() => void copyTextWithToast(secret, "API key copied")}
          >
            <CopyIcon />
            Copy
          </Button>
        </Row>
      </Overlay>
    );
  return (
    <Overlay
      open={open}
      onOpenChange={close}
      trigger={trigger}
      title={
        isOther && target ? `New API key for ${target.name}` : "New API key"
      }
      description={
        isOther && target
          ? `The key acts as ${target.name} and does not expire.`
          : "The key acts as you and does not expire."
      }
      error={error ? getErrorMessage(error) : undefined}
      primary={{
        label: "Create key",
        pendingLabel: "Creating…",
        form: formId,
        pending: isPending,
        disabled: !name.trim(),
      }}
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (isOther && target) {
            createOther.mutate({
              member: target.shortcode,
              name: name.trim(),
            });
          } else {
            createSelf.mutate();
          }
        }}
      >
        <FormFieldGroup label="Name" htmlFor={inputId}>
          <Input
            id={inputId}
            required
            maxLength={32}
            placeholder="e.g. Pantry sync script"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </FormFieldGroup>
      </form>
    </Overlay>
  );
}
