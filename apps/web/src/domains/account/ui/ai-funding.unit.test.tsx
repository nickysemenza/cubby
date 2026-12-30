import type { AiFundingStatus } from "@cubby/schemas/mail-import-settings";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { AiFundingLine, AiFundingSettings } from "./ai-funding";

const USABLE = { usable: true, blocker: null, until: null } as const;
const AVAILABLE = {
  state: "available",
  until: null,
  reason: null,
  availability: USABLE,
} as const;
const GATEWAY_EMPTY =
  '{"code":"invalid_prompt","message":"Insufficient balance; add money to your gateway or use BYOK"}';
const CONSOLE_LIMIT =
  '{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC."}}';
const budget = (overrides: Partial<AiFundingStatus> = {}): AiFundingStatus => ({
  windowStart: "2026-10-01T00:00:00.000Z",
  windowEnd: "2026-10-01T06:00:00.000Z",
  waiting: { resumeAt: null, runs: 0, work: 0 },
  credit: { spentUsd: 2.5, ...AVAILABLE },
  openaiCredit: { spentUsd: 0.25, ...AVAILABLE },
  googleCredit: { spentUsd: 0, ...AVAILABLE },
  paid: { spentUsd: 0.4, ...AVAILABLE },
  plan: { spentUsd: 0.75, ...AVAILABLE },
  ...overrides,
});
const refused = budget({
  credit: {
    spentUsd: 2.5,
    state: "refused",
    until: "2026-11-01T12:00:00.000Z",
    reason: CONSOLE_LIMIT,
    availability: {
      usable: false,
      blocker: "provider_refused",
      until: "2026-11-01T12:00:00.000Z",
    },
  },
});

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  harness = undefined;
  restore = undefined;
});

// Failure modes: the card hides a source's spend, whether it is usable, or a
// refusal with its raw reason; a refusal cannot be retried from its row.
describe("AI funding controls", () => {
  it("shows a credit refusal with its raw reason and retries Claude credit on request", async () => {
    harness = createBrowserTestHarness();
    const calls: unknown[] = [];
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "aiFunding.status") return { ok: true, data: refused };
      if (operation === "aiFunding.resetFundingRefusal") {
        calls.push(input);
        return { ok: true, data: budget() };
      }
      throw new Error(`Unexpected ${operation}`);
    });
    render(<AiFundingSettings />, { wrapper: harness.wrapper });
    expect(await screen.findByText(/Refused until Nov 1/u)).toBeVisible();
    expect(screen.queryByText(CONSOLE_LIMIT)).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Claude credit details" }),
    );
    expect(screen.getByText(CONSOLE_LIMIT)).toBeVisible();
    expect(screen.getByText("$0.40 spent")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Retry Claude credit now" }),
    );
    await waitFor(() => expect(screen.getAllByText("Usable")).toHaveLength(5));
    expect(calls).toEqual([{ source: "credit" }]);
    expect(
      screen.queryByRole("button", { name: "Retry Claude credit now" }),
    ).toBeNull();
  });

  it("summarizes funding in one line linking to System Infra", () => {
    harness = createBrowserTestHarness();
    render(<AiFundingLine budget={refused} />, { wrapper: harness.wrapper });
    expect(screen.getByText(/Claude credit \$2\.50, Refused/u)).toBeVisible();
    expect(screen.getByText(/ChatGPT plan \$0\.75, Usable/u)).toBeVisible();
    expect(screen.getByRole("link", { name: "AI funding" })).toHaveAttribute(
      "href",
      "/system/infra?view=usage#ai-funding",
    );
  });

  // Unknown quota reset must still offer the provider's usage controls, and
  // the paid row must say when the gateway has no balance.
  it("offers row actions for a plan limit and an empty gateway balance", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async () => ({
      ok: true,
      data: budget({
        plan: {
          spentUsd: 0.5,
          state: "paused",
          until: null,
          reason: "synthetic quota refusal",
          availability: { usable: false, blocker: "plan_limit", until: null },
        },
        paid: {
          spentUsd: 0,
          state: "refused",
          until: "2026-10-01T06:00:00.000Z",
          reason: GATEWAY_EMPTY,
          availability: {
            usable: false,
            blocker: "gateway_balance_empty",
            until: "2026-10-01T06:00:00.000Z",
          },
        },
      }),
    }));
    render(<AiFundingSettings />, { wrapper: harness.wrapper });
    expect(
      await screen.findByText("Usage limit · reset time unknown"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Manage usage" }),
    ).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
    expect(screen.getByText("Gateway balance empty")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Retry paid now" }),
    ).toBeVisible();
  });
});
