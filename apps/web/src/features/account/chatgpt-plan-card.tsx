import {
  CHATGPT_USAGE_URL,
  chatGptModel,
  chatGptStatus,
} from "@cubby/schemas/chatgpt";
import { getErrorMessage } from "@cubby/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";

import { copyTextWithToast } from "~/lib/clipboard";
import { formatCurrency } from "~/lib/number-format";
import { useSectionDigest } from "~/ui/data-table/detail-section-state";
import { StaticTable } from "~/ui/data-table/static-table";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/text/description";
import { StatusText } from "~/ui/text/status-text";

import { aiFundingStatusQuery } from "./ai-funding";

const STATUS_KEY = ["chatgpt", "status"];
const DISCONNECTED = z.object({ disconnected: z.boolean() });
const MODEL_KEY = ["chatgpt", "models"];
const modelList = z.array(chatGptModel);
const responseError = z.object({ error: z.string() });

async function request<T>(
  schema: z.ZodType<T>,
  path = "",
  method = "GET",
): Promise<T> {
  const response = await fetch(`/api/ai/chatgpt${path}`, { method });
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(responseError.parse(body).error);
  return schema.parse(body);
}

export function ChatGptPlanSettings() {
  const hydrated = useHydrated();
  const [setup, setSetup] = useState(false);
  const client = useQueryClient();
  const status = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => request(chatGptStatus),
    enabled: hydrated,
  });
  const budget = useQuery(aiFundingStatusQuery());
  const connected = status.data?.connected === true;
  useSectionDigest(
    status.data === undefined
      ? undefined
      : connected
        ? status.data.needsReauthorization
          ? "Connected · sign in again"
          : "Connected"
        : "Not connected",
  );
  const dismiss = useMutation({
    mutationFn: () => request(chatGptStatus, "", "PATCH"),
    onSuccess: (data) => client.setQueryData(STATUS_KEY, data),
  });
  const models = useQuery({
    queryKey: MODEL_KEY,
    queryFn: () => request(modelList, "?models"),
    enabled: hydrated && connected && !status.data?.needsReauthorization,
    retry: false,
  });
  const disconnect = useMutation({
    mutationFn: () => request(DISCONNECTED, "", "DELETE"),
    onSuccess: async () => {
      client.removeQueries({ queryKey: MODEL_KEY });
      await status.refetch();
      setSetup(false);
    },
  });
  const command = hydrated
    ? `pnpm apple cli chatgpt connect --base-url ${window.location.origin}`
    : "";

  return (
    <div className="space-y-3">
      <Description size="xs">
        Use your ChatGPT subscription for Cubby’s OpenAI tasks and
        purchase-import agent. Cubby keeps its current Luna and Sol models.
      </Description>

      {budget.data && connected && !status.data?.needsReauthorization ? (
        <p className="text-sm text-muted-foreground">
          When your plan’s usage limit or Cubby’s{" "}
          {formatCurrency(budget.data.plan.limitUsd)} per 6-hour plan cap is
          reached, background work continues on paid billing within the
          household’s {formatCurrency(budget.data.paid.limitUsd)} per 6-hour
          paid budget.
        </p>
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
              Background AI work in Cubby uses your ChatGPT plan. Manage usage
              in ChatGPT settings.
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
          <Stack gap="sm">
            <StatusText tone="destructive">
              {getErrorMessage(status.error)}
            </StatusText>
            <Button variant="outline" onClick={() => void status.refetch()}>
              Retry connection
            </Button>
          </Stack>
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
              <Button variant="outline" onClick={() => setSetup(true)}>
                Reconnect ChatGPT
              </Button>
              <Button
                variant="outline"
                disabled={disconnect.isPending}
                onClick={() => disconnect.mutate()}
              >
                {disconnect.isPending ? "Disconnecting…" : "Disconnect ChatGPT"}
              </Button>
            </Row>
            <p className="text-sm text-muted-foreground">
              {status.data?.needsReauthorization
                ? "Cubby skips this plan until you reconnect and uses the next available funding source. Subscription-only tasks remain unavailable."
                : "This connection powers the household’s Workers calls. Subscription limits apply. Embeddings and other providers retain their existing billing."}
            </p>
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
                  />
                </div>
              </>
            ) : null}
          </>
        ) : (
          <Row align="center" justify="between" gap="sm" wrap>
            <StatusText>Not connected.</StatusText>
            <Button onClick={() => setSetup(true)}>
              Continue with ChatGPT
            </Button>
          </Row>
        )}
        {setup ? (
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
            <code className="rounded-md bg-muted p-3 text-xs break-all">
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
          <StatusText tone="destructive">
            {getErrorMessage(dismiss.error)}
          </StatusText>
        ) : null}
        {disconnect.isError ? (
          <StatusText tone="destructive">
            {getErrorMessage(disconnect.error)}
          </StatusText>
        ) : null}
      </Stack>
    </div>
  );
}

function AvailableModels({
  models,
  pending,
  error,
}: {
  models: z.infer<typeof modelList> | undefined;
  pending: boolean;
  error: Error | null;
}) {
  return (
    <>
      {" "}
      {pending ? (
        <StatusText>Loading available models…</StatusText>
      ) : error !== null ? (
        <StatusText tone="destructive">{getErrorMessage(error)}</StatusText>
      ) : models?.length ? (
        <StaticTable
          rows={models}
          rowKey={(model) => model.slug}
          columns={[
            {
              id: "name",
              header: "Model",
              cellClassName: "break-words whitespace-normal",
              cell: (model) => model.display_name,
            },
            {
              id: "id",
              header: "Model ID",
              cellClassName: "font-mono break-all whitespace-normal",
              cell: (model) => model.slug,
            },
          ]}
        />
      ) : (
        <StatusText>No models are available for this account.</StatusText>
      )}
    </>
  );
}
