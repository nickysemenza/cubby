import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  authAccountsQuery,
  authApiKeysQuery,
  authSessionsQuery,
} from "./account-queries";
import { PurchaseImportAgentConnection } from "./purchase-import-agent-connection";
import { GmailAccessSettings, SettingsAccessPage } from "./settings-page";

const createKey = vi.fn();

const key = {
  id: "test-key",
  name: "Example sync",
  start: "example",
  createdAt: new Date("2026-12-23T12:00:00Z"),
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  harness?.dispose();
  restoreDispatch = undefined;
  harness = undefined;
  vi.unstubAllGlobals();
  createKey.mockReset();
});

async function renderAccess(keys: (typeof key)[]) {
  harness = createBrowserTestHarness();
  harness.queryClient.setQueryDefaults(authApiKeysQuery.queryKey, {
    staleTime: Infinity,
  });
  harness.queryClient.setQueryDefaults(authSessionsQuery.queryKey, {
    staleTime: Infinity,
  });
  vi.stubGlobal(
    "fetch",
    async (request: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        request instanceof Request ? request.url : String(request),
        window.location.origin,
      );
      if (url.pathname.endsWith("/api-key/list"))
        return Response.json({ apiKeys: keys });
      if (url.pathname.endsWith("/api-key/create")) {
        createKey(JSON.parse(String(init?.body)));
        keys = [key];
        return Response.json({ ...key, key: "synthetic-key" });
      }
      if (url.pathname.endsWith("/get-session")) return Response.json(null);
      throw new Error(`Unexpected auth operation: ${url.pathname}`);
    },
  );
  // UI files share the auth client. Load this fixture's session before
  // SessionSettings reads the cached value on its first render.
  const session = renderHook(() => authClient.useSession());
  await act(async () => {
    await session.result.current.refetch();
  });
  session.unmount();
  harness.queryClient.setQueryData(authSessionsQuery.queryKey, []);
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation === "oauth.listConnectedApps") return { ok: true, data: [] };
    throw new Error(`Unexpected synthetic operation: ${operation}`);
  });
  render(<SettingsAccessPage />, { wrapper: harness.wrapper });
  return within(await screen.findByRole("region", { name: "API keys" }));
}

it("creates a first API key from the empty Access section", async () => {
  const apiKeys = await renderAccess([]);
  const trigger = apiKeys.getByRole("button", { name: "New API key" });
  expect(trigger).toBeVisible();
  trigger.focus();
  expect(trigger).toHaveFocus();
  fireEvent.click(trigger);

  const dialog = await screen.findByRole("dialog", { name: "New API key" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
    target: { value: key.name },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create key" }));

  const result = await screen.findByRole("dialog", {
    name: "Copy your new key",
  });
  expect(
    within(result).getByRole("textbox", { name: "New API key" }),
  ).toHaveValue("synthetic-key");
  expect(createKey).toHaveBeenCalledWith({
    name: key.name,
    configId: "http-api",
  });
  fireEvent.click(within(result).getByRole("button", { name: "Done" }));
  expect(await apiKeys.findByText(key.name)).toBeVisible();
  await waitFor(() =>
    expect(apiKeys.getByRole("button", { name: "New API key" })).toHaveFocus(),
  );
});

it("does not submit a whitespace-only API key name on Enter/form submit", async () => {
  const apiKeys = await renderAccess([]);
  fireEvent.click(apiKeys.getByRole("button", { name: "New API key" }));

  const dialog = await screen.findByRole("dialog", { name: "New API key" });
  const input = within(dialog).getByRole("textbox", { name: "Name" });
  fireEvent.change(input, { target: { value: "   " } });
  fireEvent.submit(input.closest("form")!);

  expect(createKey).not.toHaveBeenCalled();
});

it("shows the create action alongside controls for an existing key", async () => {
  const apiKeys = await renderAccess([key]);
  expect(await apiKeys.findByText(key.name)).toBeVisible();
  expect(apiKeys.getByRole("button", { name: "Delete" })).toBeVisible();
  fireEvent.click(apiKeys.getByRole("button", { name: "New API key" }));
  expect(
    await screen.findByRole("dialog", { name: "New API key" }),
  ).toBeVisible();
});

function renderAgent(authorized: boolean) {
  harness = createBrowserTestHarness();
  const disconnect = vi.fn();
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation === "run.disconnectAgent") {
      disconnect();
      authorized = false;
      return { ok: true, data: { authorized: false } };
    }
    if (operation !== "run.agentConnection")
      throw new Error(`Unexpected operation: ${operation}`);
    return { ok: true, data: { authorized } };
  });
  render(<PurchaseImportAgentConnection />, { wrapper: harness.wrapper });
  expect(
    screen.getByText(/group photos into items for your review/),
  ).toBeVisible();
  return disconnect;
}

it("offers authorization for photo grouping", async () => {
  renderAgent(false);
  expect(
    await screen.findByRole("button", { name: "Authorize agent" }),
  ).toHaveAttribute("href", "/api/import/agent/oauth/start");
  expect(screen.getByText("Not authorized.")).toBeVisible();
});

it("offers disconnect when already authorized", async () => {
  const disconnect = renderAgent(true);
  expect(
    await screen.findByText("Authorized until you disconnect it."),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Authorize agent" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Disconnect agent" }));
  expect(
    await screen.findByRole("button", { name: "Authorize agent" }),
  ).toBeVisible();
  expect(disconnect).toHaveBeenCalledOnce();
});

it("offers the missing Calendar grant when purchase email already has Gmail", () => {
  harness = createBrowserTestHarness();
  harness.queryClient.setQueryDefaults(authAccountsQuery.queryKey, {
    staleTime: Infinity,
  });
  harness.queryClient.setQueryData(authAccountsQuery.queryKey, [
    {
      id: "synthetic-account",
      accountId: "synthetic-provider-account",
      userId: "synthetic-member",
      createdAt: new Date("2026-12-23T12:00:00Z"),
      updatedAt: new Date("2026-12-23T12:00:00Z"),
      providerId: "google",
      scopes: [GMAIL_READONLY_SCOPE],
    },
  ]);
  render(<GmailAccessSettings />, { wrapper: harness.wrapper });
  expect(
    screen.getByText(
      "Read-only Gmail connected. Google Calendar access not granted.",
    ),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Grant Calendar access" }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Disconnect Google" }),
  ).toBeVisible();
});
