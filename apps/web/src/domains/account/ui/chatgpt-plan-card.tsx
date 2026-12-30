import {
  CHATGPT_USAGE_URL,
  chatGptModel,
  chatGptStatus,
} from "@cubby/schemas/chatgpt";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import type { SettingsMemberTarget } from "~/domains/account/ui/settings-member-scope";
import { copyTextWithToast } from "~/lib/clipboard";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  ActionFailureNotice,
  InlineLoadFailure,
  QueryError,
} from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const DISCONNECTED = z.object({ disconnected: z.boolean() });
const modelList = z.array(chatGptModel);
const responseError = z.object({ error: z.string() });

async function request<T>(
  schema: ParseableSchema<T>,
  query = "",
  method = "GET",
): Promise<T> {
  const response = await fetch(`/api/ai/chatgpt${query}`, { method });
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(responseError.parse(body).error);
  return schema.parse(body);
}

export function ChatGptPlanSettings({
  target,
  compact = false,
}: {
  target?: SettingsMemberTarget;
  compact?: boolean;
} = {}) {
  const hydrated = useHydrated();
  const [setup, setSetup] = useState(false);
  const client = useQueryClient();
  const isOther = Boolean(target && !target.isSelf);
  const memberKey = isOther && target ? target.shortcode : "self";
  const statusKey = ["chatgpt", "status", memberKey];
  const modelKey = ["chatgpt", "models", memberKey];
  const memberQuery =
    isOther && target ? `?member=${encodeURIComponent(target.shortcode)}` : "";
  const modelsQuery =
    isOther && target
      ? `?models&member=${encodeURIComponent(target.shortcode)}`
      : "?models";

  const status = useQuery({
    queryKey: statusKey,
    queryFn: () => request(chatGptStatus, memberQuery),
    enabled: hydrated,
  });
  const connected = status.data?.connected === true;
  const dismiss = useMutation({
    mutationFn: () => request(chatGptStatus, memberQuery, "PATCH"),
    onSuccess: async (data) => {
      client.setQueryData(statusKey, data);
      await client.refetchQueries({ queryKey: ["chatgpt", "status"] });
    },
  });
  const models = useQuery({
    queryKey: modelKey,
    queryFn: () => request(modelList, modelsQuery),
    enabled: hydrated && connected && !status.data?.needsReauthorization,
    retry: false,
  });
  const disconnect = useMutation({
    mutationFn: () => request(DISCONNECTED, memberQuery, "DELETE"),
    onSuccess: async () => {
      client.removeQueries({ queryKey: modelKey });
      await client.refetchQueries({ queryKey: ["chatgpt", "status"] });
      setSetup(false);
    },
  });
  const command = hydrated
    ? `pnpm apple cli chatgpt connect --base-url ${window.location.origin}`
    : "";

  return (
    <div className="space-y-3">
      {!compact ? (
        <Description size="xs">
          Use your ChatGPT plan for OpenAI tasks and purchase imports. Falls
          back to paid billing when plan limits are reached.
        </Description>
      ) : null}

      <Stack gap="md">
        {status.data?.issue ? (
          <Stack gap="sm">
            <StatusText tone="destructive">{status.data.issue}</StatusText>
            <Row align="center" gap="sm" wrap>
              <Button
                variant="outline"
                nativeButton={false}
                render={
                  <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer">
                    ChatGPT settings
                  </a>
                }
              />
              {!connected ? (
                <Button
                  variant="outline"
                  disabled={dismiss.isPending}
                  onClick={() => dismiss.mutate()}
                >
                  Dismiss warning
                </Button>
              ) : null}
            </Row>
          </Stack>
        ) : null}
        {connected &&
        !status.data?.needsReauthorization &&
        !status.data?.welcomeDismissed ? (
          <Stack gap="sm">
            <p className="text-sm">
              Cubby can use this plan for your AI work. Manage usage in ChatGPT
              settings.
            </p>
            <Button
              variant="outline"
              disabled={dismiss.isPending}
              onClick={() => dismiss.mutate()}
            >
              Got it
            </Button>
          </Stack>
        ) : null}
        {!hydrated || status.isPending ? (
          <StatusText>Checking ChatGPT connection…</StatusText>
        ) : status.isError ? (
          <QueryError query={status} title="the ChatGPT connection" />
        ) : connected ? (
          <>
            <Row align="center" justify="between" gap="sm" wrap>
              <div className="min-w-0 text-sm">
                <p className="font-medium">
                  {status.data?.needsReauthorization
                    ? "ChatGPT needs reconnection"
                    : "Using ChatGPT plan"}
                </p>
                <p className="break-words text-muted-foreground">
                  {status.data?.email}
                </p>
              </div>
              {!isOther ? (
                <Button variant="outline" onClick={() => setSetup(true)}>
                  Reconnect ChatGPT
                </Button>
              ) : null}
              <Button
                variant="outline"
                disabled={disconnect.isPending}
                onClick={() => disconnect.mutate()}
              >
                {disconnect.isPending ? "Disconnecting…" : "Disconnect ChatGPT"}
              </Button>
            </Row>
            {status.data?.needsReauthorization ? (
              <p className="text-xs text-muted-foreground">
                {isOther && target
                  ? `Skipped until ${target.name} reconnects from their own login. Subscription-only tasks stay paused.`
                  : "Skipped until reconnected. Subscription-only tasks stay paused."}
              </p>
            ) : null}
            {!status.data?.needsReauthorization ? (
              <>
                <Row align="center" justify="between" gap="sm" wrap>
                  <Button
                    variant="outline"
                    nativeButton={false}
                    render={
                      <a
                        href={CHATGPT_USAGE_URL}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Manage usage
                      </a>
                    }
                  />
                  <Button
                    variant="outline"
                    disabled={models.isFetching}
                    onClick={() => void models.refetch()}
                  >
                    Refresh models
                  </Button>
                </Row>
                <div>
                  <h3 className="mb-2 text-sm font-medium">Available models</h3>
                  <AvailableModels
                    models={models.data}
                    pending={models.isPending}
                    error={models.error}
                    onRetry={() => void models.refetch()}
                  />
                </div>
              </>
            ) : null}
          </>
        ) : isOther && target ? (
          <StatusText>
            Not connected. Sign in as {target.name} to connect their ChatGPT
            plan.
          </StatusText>
        ) : (
          <Row align="center" justify="between" gap="sm" wrap>
            <StatusText>Not connected.</StatusText>
            <Button onClick={() => setSetup(true)}>
              Continue with ChatGPT
            </Button>
          </Row>
        )}
        {setup && !isOther ? (
          <Stack gap="sm">
            <p className="text-sm">
              From your local Cubby checkout on your Mac, run the command below.
              It uses your stored Cubby CLI login, then opens ChatGPT sign-in in
              your browser. Credentials stay on Workers after setup; your Mac
              can close.
            </p>
            <p className="text-sm">
              If the CLI is signed out, first run:
              <code className="break-all">
                pnpm apple cli auth login --base-url{" "}
                {hydrated ? window.location.origin : ""}
              </code>
              .
            </p>
            <code className="rounded-well bg-well p-3 text-xs break-all">
              {command}
            </code>
            <Row gap="sm" wrap>
              <Button
                variant="outline"
                onClick={() =>
                  void copyTextWithToast(command, "Connection command copied")
                }
              >
                Copy command
              </Button>
              <Button variant="outline" onClick={() => void status.refetch()}>
                Check connection
              </Button>
            </Row>
          </Stack>
        ) : null}
        {dismiss.isError ? (
          <ActionFailureNotice
            title="Couldn't dismiss the notice"
            error={dismiss.error}
          />
        ) : null}
        {disconnect.isError ? (
          <ActionFailureNotice
            title="Couldn't disconnect ChatGPT"
            error={disconnect.error}
          />
        ) : null}
      </Stack>
    </div>
  );
}

function AvailableModels({
  models,
  pending,
  error,
  onRetry,
}: {
  models: z.infer<typeof modelList> | undefined;
  pending: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  return pending ? (
    <StatusText>Loading available models…</StatusText>
  ) : error !== null ? (
    <InlineLoadFailure
      title="available models"
      error={error}
      onRetry={onRetry}
    />
  ) : models?.length ? (
    <StaticTable
      rows={models}
      rowKey={(model) => model.slug}
      columns={(col) => [
        col.text("Model", (model) => model.display_name, {
          cellClassName: "break-words whitespace-normal",
        }),
        col.text("Model ID", (model) => model.slug, {
          cellClassName: "font-mono break-all whitespace-normal",
        }),
      ]}
    />
  ) : (
    <StatusText>No models are available for this account.</StatusText>
  );
}
