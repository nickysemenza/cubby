import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  authAccountsQuery,
  authApiKeysQuery,
  authSessionsQuery,
} from "./account-queries";
import {
  SettingsAccessPage,
  SettingsAccountPage,
  SettingsAppearancePage,
  SettingsPage,
} from "./settings-page";
import { ShopConnection } from "./shop-connection";

const ALEX_SHORTCODE = parseShortcodeFor("ledgerParty", "LPY-4K7M");
const SAM_SHORTCODE = parseShortcodeFor("ledgerParty", "LPY-8N3P");

const ROSTER = {
  users: [
    {
      id: "user-alex",
      name: "Alex",
      email: "alex@example.com",
      image: null,
      ledgerParty: { shortcode: ALEX_SHORTCODE, name: "Alex" },
    },
    {
      id: "user-sam",
      name: "Sam",
      email: "sam@example.com",
      image: null,
      ledgerParty: { shortcode: SAM_SHORTCODE, name: "Sam" },
    },
  ],
  parties: [
    { shortcode: ALEX_SHORTCODE, name: "Alex", userId: "user-alex" },
    { shortcode: SAM_SHORTCODE, name: "Sam", userId: "user-sam" },
  ],
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  harness?.dispose();
  restoreDispatch = undefined;
  harness = undefined;
  window.localStorage.removeItem("cubby:settings-member-view");
  vi.unstubAllGlobals();
});

async function setupHarness(
  onOperation: Parameters<typeof overrideOperationDispatch>[0],
) {
  harness = createBrowserTestHarness();
  harness.queryClient.setQueryDefaults(authAccountsQuery.queryKey, {
    staleTime: Infinity,
  });
  harness.queryClient.setQueryDefaults(authSessionsQuery.queryKey, {
    staleTime: Infinity,
  });
  harness.queryClient.setQueryDefaults(authApiKeysQuery.queryKey, {
    staleTime: Infinity,
  });
  vi.stubGlobal("fetch", async (request: RequestInfo | URL) => {
    const url = new URL(
      request instanceof Request ? request.url : String(request),
      window.location.origin,
    );
    if (url.pathname.endsWith("/get-session")) {
      return Response.json({
        user: {
          id: "user-alex",
          name: "Alex",
          email: "alex@example.com",
          image: null,
        },
        session: { id: "sess-alex-1" },
      });
    }
    if (url.pathname.endsWith("/list-accounts")) return Response.json([]);
    if (url.pathname.endsWith("/list-sessions")) return Response.json([]);
    if (url.pathname.endsWith("/api-key/list"))
      return Response.json({ apiKeys: [] });
    throw new Error(`Unexpected auth fetch: ${url.pathname}`);
  });
  const session = renderHook(() => authClient.useSession());
  await act(async () => {
    await session.result.current.refetch();
  });
  session.unmount();
  harness.queryClient.setQueryData(authAccountsQuery.queryKey, []);
  harness.queryClient.setQueryData(authSessionsQuery.queryKey, []);
  harness.queryClient.setQueryData(authApiKeysQuery.queryKey, []);
  restoreDispatch = overrideOperationDispatch(onOperation);
  return harness;
}

describe("Settings side-by-side household toggle and cross-member editing", () => {
  it("keeps Mine quiet by default, toggles Both members on Account, and edits the other member's profile", async () => {
    const calls: Array<{ operation: string; input: unknown }> = [];
    let samName = "Sam";
    const h = await setupHarness(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "ledgerParty.memberLogins")
        return { ok: true, data: ROSTER };
      if (operation === "calendar.listEditableGoogleCalendars")
        return { ok: true, data: { connections: [] } };
      if (operation === "account.memberSettings") {
        return {
          ok: true,
          data: {
            profile: {
              userId: "user-sam",
              name: samName,
              email: "sam@example.com",
              image: null,
              ledgerPartyShortcode: SAM_SHORTCODE,
              ledgerPartyName: "Sam",
              isSelf: false,
            },
            hasPassword: true,
            google: null,
          },
        };
      }
      if (operation === "account.updateProfileName") {
        const body = input as { member?: string; name: string };
        samName = body.name;
        return {
          ok: true,
          data: {
            userId: "user-sam",
            name: samName,
            email: "sam@example.com",
            image: null,
            ledgerPartyShortcode: SAM_SHORTCODE,
            ledgerPartyName: "Sam",
            isSelf: false,
          },
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });

    render(<SettingsAccountPage />, { wrapper: h.wrapper });

    // Toggle appears once the two-member roster loads; Mine is default.
    const bothButton = await screen.findByRole("button", {
      name: "Both members",
    });
    expect(screen.getByRole("button", { name: "Mine" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      screen.queryByText(/Sign in as Sam to connect Google/u),
    ).not.toBeInTheDocument();

    fireEvent.click(bothButton);
    expect(bothButton).toHaveAttribute("aria-pressed", "true");
    expect(window.localStorage.getItem("cubby:settings-member-view")).toBe(
      "both",
    );

    // Sam's profile and self-only Google OAuth notice render in Sam's column.
    const samNameInput = await screen.findByDisplayValue("Sam");
    expect(
      await screen.findByText(/Sign in as Sam to connect Google/u),
    ).toBeVisible();
    expect(
      screen.getByText(/Only Sam can change their password/u),
    ).toBeVisible();

    fireEvent.change(samNameInput, { target: { value: "Sam Rivera" } });
    const samForm = samNameInput.closest("form")!;
    fireEvent.click(within(samForm).getByRole("button", { name: "Save" }));

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        operation: "account.updateProfileName",
        input: { member: SAM_SHORTCODE, name: "Sam Rivera" },
      });
    });
  });

  it("revokes the other member's session and creates an API key for them on Access", async () => {
    window.localStorage.setItem("cubby:settings-member-view", "both");
    const calls: Array<{ operation: string; input: unknown }> = [];
    let samSessions = [
      {
        id: "sess-sam-1",
        ipAddress: "198.51.100.12",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0",
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-29T10:00:00.000Z",
        expiresAt: "2027-01-20T10:00:00.000Z",
        isCurrent: false,
      },
    ];
    let samKeys: Array<{
      id: string;
      name: string | null;
      start: string | null;
      prefix: string | null;
      createdAt: string;
      lastRequest: string | null;
      expiresAt: string | null;
    }> = [];

    const h = await setupHarness(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "ledgerParty.memberLogins")
        return { ok: true, data: ROSTER };
      if (operation === "oauth.listConnectedApps")
        return { ok: true, data: [] };
      if (operation === "account.listSessions")
        return { ok: true, data: samSessions };
      if (operation === "account.revokeSession") {
        samSessions = [];
        return { ok: true, data: { revoked: true } };
      }
      if (operation === "account.listApiKeys")
        return { ok: true, data: samKeys };
      if (operation === "account.createApiKey") {
        const body = input as { member?: string; name: string };
        const created = {
          id: "key-sam-1",
          name: body.name,
          start: "cubby_12",
          prefix: "cubby_",
          createdAt: "2026-12-30T10:00:00.000Z",
          lastRequest: null,
          expiresAt: null,
        };
        samKeys = [created];
        return {
          ok: true,
          data: { ...created, key: "cubby_1234567890synthetic" },
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });

    render(<SettingsAccessPage />, { wrapper: h.wrapper });

    const samSessionsList = await screen.findByLabelText("Sam's sessions");
    const revokeBtn = within(samSessionsList).getByRole("button", {
      name: "Revoke",
    });
    fireEvent.click(revokeBtn);

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        operation: "account.revokeSession",
        input: { member: SAM_SHORTCODE, sessionId: "sess-sam-1" },
      });
    });

    const apiKeySection = screen.getByRole("region", { name: "API keys" });
    const samApiCell = apiKeySection.querySelector(
      `[data-settings-member="${SAM_SHORTCODE}"]`,
    )!;
    fireEvent.click(
      within(samApiCell as HTMLElement).getByRole("button", {
        name: "New API key",
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "New API key for Sam",
    });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Sam sync script" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create key" }));

    expect(
      await screen.findByRole("dialog", { name: "Copy Sam's new key" }),
    ).toBeVisible();
    expect(calls).toContainEqual({
      operation: "account.createApiKey",
      input: { member: SAM_SHORTCODE, name: "Sam sync script" },
    });
  });

  it("toggles the other member's Mail import and renders History crawl once as Household", async () => {
    window.localStorage.setItem("cubby:settings-member-view", "both");
    const calls: Array<{ operation: string; input: unknown }> = [];
    let samEnabled = false;
    const emptySearches = {
      vendors: { total: 4, completed: 2 },
      charges: { total: 2, completed: 1 },
      senders: { total: 0, completed: 0 },
      inProgress: null,
      nextPending: [],
    };

    const h = await setupHarness(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "ledgerParty.memberLogins")
        return { ok: true, data: ROSTER };
      if (operation === "observability.householdPulse")
        return { ok: true, data: { data: { sourceHeartbeats: [] } } };
      if (operation === "account.memberSettings") {
        return {
          ok: true,
          data: {
            profile: {
              userId: "user-sam",
              name: "Sam",
              email: "sam@example.com",
              image: null,
              ledgerPartyShortcode: SAM_SHORTCODE,
              ledgerPartyName: "Sam",
              isSelf: false,
            },
            hasPassword: false,
            google: {
              accountId: "g-sam",
              createdAt: "2026-10-01T00:00:00.000Z",
              gmail: true,
              calendar: true,
            },
          },
        };
      }
      if (operation === "purchaseImport.mailImport") {
        const body = (input ?? {}) as { member?: string };
        if (body.member === SAM_SHORTCODE) {
          return {
            ok: true,
            data: {
              historicalEnabled: true,
              mailboxes: [
                {
                  mailboxId: "sam-mailbox",
                  label: "Sam · Gmail",
                  enabled: samEnabled,
                  householdReceiptLookup: true,
                  searches: emptySearches,
                  searchDays: [],
                  lastSearchAt: null,
                  lastCheckedAt: null,
                },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            historicalEnabled: true,
            mailboxes: [
              {
                mailboxId: "alex-mailbox",
                label: "Alex · Gmail",
                enabled: true,
                householdReceiptLookup: true,
                searches: emptySearches,
                searchDays: [],
                lastSearchAt: null,
                lastCheckedAt: null,
              },
            ],
          },
        };
      }
      if (operation === "purchaseImport.setMailImport") {
        const body = input as {
          mailboxId: string;
          enabled: boolean;
          member?: string;
        };
        if (body.member === SAM_SHORTCODE) samEnabled = body.enabled;
        return {
          ok: true,
          data: {
            historicalEnabled: true,
            mailboxes: [
              {
                mailboxId: "sam-mailbox",
                label: "Sam · Gmail",
                enabled: samEnabled,
                householdReceiptLookup: true,
                searches: emptySearches,
                searchDays: [],
                lastSearchAt: null,
                lastCheckedAt: null,
              },
            ],
          },
        };
      }
      if (operation === "run.agentConnection") {
        const body = (input ?? {}) as { member?: string };
        return {
          ok: true,
          data: { authorized: body.member !== SAM_SHORTCODE },
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });

    render(<SettingsPage section="purchases" />, { wrapper: h.wrapper });

    const samSwitch = await screen.findByRole("switch", {
      name: /Sam · Gmail/u,
    });
    expect(samSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(samSwitch);

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        operation: "purchaseImport.setMailImport",
        input: {
          mailboxId: "sam-mailbox",
          enabled: true,
          member: SAM_SHORTCODE,
        },
      });
    });

    // Household history crawl appears once as a shared full-width band.
    expect(screen.getAllByText("Continuous history crawl")).toHaveLength(1);
    expect(
      await screen.findByText(
        /Sign in as Sam to authorize their import agent/u,
      ),
    ).toBeVisible();
  });

  it("keeps Shop device OAuth self-only for the other member while allowing disconnect", async () => {
    let connected = false;
    const calls: Array<{ operation: string; input: unknown }> = [];
    const h = await setupHarness(async (operation, input) => {
      calls.push({ operation, input });
      if (operation === "shop.status") {
        return {
          ok: true,
          data: {
            connected,
            authMode: connected ? "device" : null,
            accountEmail: connected ? "sam@example.com" : null,
            issue: null,
            retryAfterMs: 0,
            device: connected
              ? null
              : {
                  verificationUrl: "https://shop.app/activate",
                  userCode: "ABCD-EFGH",
                  expiresAt: Date.now() + 60_000,
                  nextPollAt: Date.now() + 5_000,
                },
            syncHealth: null,
          },
        };
      }
      if (operation === "shop.disconnect") {
        connected = false;
        return {
          ok: true,
          data: {
            connected: false,
            authMode: null,
            accountEmail: null,
            issue: null,
            retryAfterMs: 0,
            device: null,
            syncHealth: null,
          },
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });

    const target = {
      shortcode: SAM_SHORTCODE,
      name: "Sam",
      email: "sam@example.com",
      image: null,
      userId: "user-sam",
      isSelf: false,
    };

    const view = render(<ShopConnection target={target} />, {
      wrapper: h.wrapper,
    });
    expect(
      await screen.findByText(/Sign in as Sam to connect Shop\./u),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Connect Shop" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("ABCD-EFGH")).not.toBeInTheDocument();

    connected = true;
    view.unmount();
    h.queryClient.clear();
    render(<ShopConnection target={target} />, { wrapper: h.wrapper });
    const disconnectBtn = await screen.findByRole("button", {
      name: "Disconnect Shop",
    });
    fireEvent.click(disconnectBtn);
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        operation: "shop.disconnect",
        input: { member: SAM_SHORTCODE },
      });
    });
  });

  it("does not show the member view toggle on browser-local Appearance settings", async () => {
    let rosterResolved = false;
    const h = await setupHarness(async (operation) => {
      if (operation === "ledgerParty.memberLogins") {
        rosterResolved = true;
        return { ok: true, data: ROSTER };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });

    render(<SettingsAppearancePage />, { wrapper: h.wrapper });
    await vi.waitFor(() => {
      expect(rosterResolved).toBe(true);
    });
    expect(
      screen.queryByRole("button", { name: "Both members" }),
    ).not.toBeInTheDocument();
  });
});
