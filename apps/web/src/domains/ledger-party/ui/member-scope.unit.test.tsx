import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { useMemberScope } from "./member-scope";

const ALEX = parseShortcodeFor("ledgerParty", "LPY-4K7M");
const SAM = parseShortcodeFor("ledgerParty", "LPY-8N3P");

const ROSTER = {
  users: [],
  parties: [
    { shortcode: SAM, name: "Sam Example", userId: "user-sam" },
    { shortcode: ALEX, name: "Alex Example", userId: "user-alex" },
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

async function signInAs(userId: string) {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      user: { id: userId, name: "Example", email: "example@example.com" },
      session: { id: "session-example" },
    }),
  );
  const session = renderHook(() => authClient.useSession());
  await act(async () => {
    await session.result.current.refetch();
  });
  session.unmount();
}

/** Renders the hook, keeping every committed scope so a flash is visible. */
function renderScope(roster: () => Promise<typeof ROSTER>, cached = false) {
  harness = createBrowserTestHarness();
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation !== "ledgerParty.memberLogins")
      throw new Error(`Unexpected operation: ${operation}`);
    return { ok: true, data: await roster() };
  });
  if (cached)
    harness.queryClient.setQueryData(
      ledgerParty.memberLogins.queryKey(null),
      ROSTER,
    );
  const seen: ReturnType<typeof useMemberScope>[] = [];
  const view = renderHook(
    () => {
      const scope = useMemberScope();
      seen.push(scope);
      return scope;
    },
    { wrapper: harness.wrapper },
  );
  return { ...view, seen };
}

describe("useMemberScope", () => {
  it("shows everything and no toggle to someone not linked to a member", async () => {
    await signInAs("user-unlinked");
    const { result } = renderScope(async () => ROSTER);
    await vi.waitFor(() => expect(result.current.members).toHaveLength(2));

    expect(result.current).toMatchObject({
      view: "mine",
      selfMember: null,
      showToggle: false,
      isBoth: true,
    });
    expect(result.current.shown).toEqual(result.current.members);
    expect([ALEX, SAM, null].map(result.current.includes)).toEqual([
      true,
      true,
      true,
    ]);
  });

  it.each([
    ["is still loading", () => new Promise<never>(() => {})],
    ["failed to load", () => Promise.reject(new Error("Synthetic outage"))],
  ])("hides nothing while the roster %s", async (_, roster) => {
    await signInAs("user-alex");
    const { result } = renderScope(roster);
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.showToggle).toBe(false);
    expect(result.current.shown).toEqual([]);
    expect([ALEX, SAM, undefined].map(result.current.includes)).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("never commits the other member's rows on Mine once the roster is cached", async () => {
    await signInAs("user-alex");
    const { result, seen } = renderScope(async () => ROSTER, true);

    expect(seen.map((scope) => scope.includes(SAM))).not.toContain(true);
    expect(result.current.includes(ALEX)).toBe(true);
    expect(result.current.includes(null)).toBe(true);
    expect(result.current.shown.map(({ shortcode }) => shortcode)).toEqual([
      ALEX,
    ]);

    act(() => result.current.setView("both"));
    expect(result.current.isBoth).toBe(true);
    expect(result.current.includes(SAM)).toBe(true);
    // Settings and Sources read this same stored choice.
    expect(window.localStorage.getItem("cubby:settings-member-view")).toBe(
      "both",
    );
  });
});
