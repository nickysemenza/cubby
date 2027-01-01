import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkMailControls } from "./work-ledger-controls";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
});

it.each(["read_new_mail", "find_old_order_email"] as const)(
  "pauses and undoes %s after a reload",
  async (goalId) => {
    harness = createBrowserTestHarness();
    const writes: OperationWireValue[] = [];
    const history = goalId === "find_old_order_email";
    const label = history ? "Household mail history" : "Daily test mailbox";
    let enabled = true;
    let control: { revision: string; pauseReason: string | null } | undefined;
    const revision = "mail_c7027e2a3599429f955198ca6a983abe";
    const reason = "Waiting for a mailbox review";
    const mailbox = {
      householdReceiptLookup: false,
      searches: {
        vendors: { completed: 0, total: 0 },
        charges: { completed: 0, total: 0 },
        senders: { completed: 0, total: 0 },
        inProgress: null,
        nextPending: [],
      },
      searchDays: [],
      lastSearchAt: null,
      lastCheckedAt: null,
    };
    const dispatch: Parameters<typeof overrideOperationDispatch>[0] = async (
      operation,
      input,
    ) => {
      if (
        operation ===
        (history
          ? "purchaseImport.setMailHistory"
          : "purchaseImport.setMailImport")
      ) {
        writes.push(input);
        enabled = (input as { enabled: boolean }).enabled;
        control = { revision, pauseReason: enabled ? null : reason };
      } else if (operation !== "purchaseImport.mailImport") {
        throw new Error(`Unexpected operation ${operation}`);
      }
      return {
        ok: true,
        data: {
          historicalEnabled: history && enabled,
          ...(history && { historyControl: control }),
          mailboxes: [
            {
              ...mailbox,
              mailboxId: "daily-mailbox",
              label: "Daily test mailbox",
              enabled: history || enabled,
              ...(!history && { control }),
            },
            {
              ...mailbox,
              mailboxId: "off-mailbox",
              label: "Disabled test mailbox",
              enabled: false,
            },
          ],
        },
      };
    };
    restore = overrideOperationDispatch(dispatch);
    const mounted = render(<WorkMailControls goalId={goalId} />, {
      wrapper: harness.wrapper,
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: `Pause source ${label}`,
      }),
    );
    expect(
      screen.queryByRole("button", {
        name: "Pause source Disabled test mailbox",
      }),
    ).toBeNull();
    expect(
      screen.getByText(
        history
          ? /Pauses historical searches across household mailboxes/u
          : /Pauses new scheduled scans.*Daily test mailbox/u,
      ),
    ).toBeVisible();
    const pause = screen.getByRole("button", {
      name: history ? "Pause mail history" : "Pause mailbox",
    });
    expect(pause).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), {
      target: { value: reason },
    });
    fireEvent.click(pause);
    expect(await screen.findByText(reason)).toBeVisible();
    mounted.unmount();
    restore();
    harness.dispose();
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(dispatch);
    render(<WorkMailControls goalId={goalId} />, { wrapper: harness.wrapper });
    expect(await screen.findByText(reason)).toBeVisible();
    expect(
      screen.queryByRole("button", {
        name: "Undo pause for Disabled test mailbox",
      }),
    ).toBeNull();
    fireEvent.click(
      await screen.findByRole("button", {
        name: `Undo pause for ${label}`,
      }),
    );
    await waitFor(() =>
      expect(writes).toEqual([
        {
          ...(!history && { mailboxId: "daily-mailbox" }),
          enabled: false,
          sourceControl: { intent: "pause", revision: null, reason },
        },
        {
          ...(!history && { mailboxId: "daily-mailbox" }),
          enabled: true,
          sourceControl: { intent: "undo", revision },
        },
      ]),
    );
    expect(
      await screen.findByRole("button", {
        name: `Pause source ${label}`,
      }),
    ).toBeVisible();
  },
);
