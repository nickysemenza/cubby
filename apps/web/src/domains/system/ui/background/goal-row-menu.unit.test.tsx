import {
  countProgress,
  fractionProgress,
  type BackgroundGoalAccount,
  type BackgroundGoalEntry,
  type BackgroundGoalSource,
} from "@cubby/schemas/background-overview";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { MailImportStatus } from "@cubby/schemas/mail-import-settings";
import type { WorkGoalId } from "@cubby/schemas/values/work-goals";
import { defaultParseSearch } from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import {
  getEntityFilters,
  referenceFilterOptionsKey,
} from "~/entity/filter-manifest";
import { search as emailEntitySearch } from "~/entity/generated/entity-search.email.gen";
import { search as txEntitySearch } from "~/entity/generated/entity-search.financialTransaction.gen";
import { ManifestFilterBar } from "~/entity/table/manifest-filter-bar";
import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { GoalRowMenu, importEmailsSearch } from "./goal-row-menu";

const ALEX = parseShortcodeFor("ledgerParty", "LPY-4K7M");
const SAM = parseShortcodeFor("ledgerParty", "LPY-8N3P");
const ACCT_ALEX = parseShortcodeFor("vendorAccount", "VACCT-2M9K");
const ACCT_SAM = parseShortcodeFor("vendorAccount", "VACCT-6P4R");
const VEN_GROCER = parseShortcodeFor("vendor", "VEN-5B8Q");
const RUN_SYNTH = parseShortcodeFor("run", "RUN-9C3V");

const ROSTER = {
  users: [],
  parties: [
    { shortcode: ALEX, name: "Alex Example", userId: "user-alex" },
    { shortcode: SAM, name: "Sam Example", userId: "user-sam" },
  ],
};

const emptySearch = { completed: 0, total: 0 };
const MAILBOX_STATUS = {
  historicalEnabled: false,
  mailboxes: [
    {
      mailboxId: "synthetic-mailbox",
      label: "Example Inbox",
      enabled: false,
      householdReceiptLookup: false,
      searches: {
        vendors: emptySearch,
        charges: emptySearch,
        senders: emptySearch,
        inProgress: null,
        nextPending: [],
      },
      searchDays: [],
      lastSearchAt: null,
      lastCheckedAt: null,
    },
  ],
} satisfies MailImportStatus;

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  harness?.dispose();
  restoreDispatch = undefined;
  harness = undefined;
  vi.unstubAllGlobals();
});

async function signInAs(userId: string) {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      user: { id: userId, name: "Alex Example", email: "alex@example.com" },
      session: { id: "session-synthetic" },
    }),
  );
  const session = renderHook(() => authClient.useSession());
  await act(async () => {
    await session.result.current.refetch();
  });
  session.unmount();
}

function makeGoal(id: WorkGoalId): BackgroundGoalEntry {
  return {
    id,
    label: `Goal ${id}`,
    target: "Synthetic target",
    progress: fractionProgress(5, 10, "items"),
    secondaryMeasure: null,
    state: "waiting",
    stateLabel: "Waiting",
    reason: "Synthetic reason",
    nextItemRule: "Synthetic rule",
    schedule: null,
    blocker: null,
    nextAt: null,
    overlapNote: null,
    oldestWaitingAt: null,
    trend: null,
    sources: [],
  };
}

function makeSource(
  overrides: Partial<BackgroundGoalSource> = {},
): BackgroundGoalSource {
  return {
    id: "source:synthetic",
    label: "Alex · Saved mail",
    memberShortcode: ALEX,
    progress: fractionProgress(5, 10, "emails"),
    state: "waiting",
    stateLabel: "Waiting",
    reason: "Synthetic source",
    blocker: null,
    nextAt: null,
    accounts: [],
    accountsTotal: 0,
    accountsTruncated: false,
    measures: null,
    overlap: null,
    ...overrides,
  };
}

function makeAccount(
  overrides: Partial<BackgroundGoalAccount> = {},
): BackgroundGoalAccount {
  return {
    vendorAccountId: ACCT_ALEX,
    vendorId: VEN_GROCER,
    label: "Example Grocer · Alex",
    memberShortcode: ALEX,
    progress: countProgress(3, "items"),
    state: "waiting",
    stateLabel: "Waiting",
    reason: "Synthetic account",
    blocker: null,
    countsShared: false,
    measures: null,
    ...overrides,
  };
}

function setupHarness(
  handler?: (
    operation: string,
    input: unknown,
  ) => Promise<{ ok: true; data: OperationWireValue }>,
) {
  harness = createBrowserTestHarness();
  harness.queryClient.setQueryData(
    ledgerParty.memberLogins.queryKey(null),
    ROSTER,
  );
  const calls: { operation: string; input: unknown }[] = [];
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    calls.push({ operation, input });
    if (handler) return handler(operation, input);
    if (operation === ledgerParty.memberLogins.id) {
      return { ok: true, data: ROSTER as unknown as OperationWireValue };
    }
    if (operation === purchaseImport.mailImport.id) {
      return {
        ok: true,
        data: MAILBOX_STATUS as unknown as OperationWireValue,
      };
    }
    if (operation === purchaseImport.controlledMailImport.id) {
      return {
        ok: true,
        data: { run: RUN_SYNTH, state: "queued" } as OperationWireValue,
      };
    }
    if (operation === run.startRepair.id) {
      return {
        ok: true,
        data: { runId: RUN_SYNTH, created: true } as OperationWireValue,
      };
    }
    if (operation === "entity.list") {
      return {
        ok: true,
        data: {
          items: [{ id: RUN_SYNTH, fields: {} }],
          selectedFields: [],
          meta: {
            totalCount: 1,
            pageIndex: 0,
            pageSize: 1,
            hasNextPage: false,
          },
        } as OperationWireValue,
      };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });
  return { harness, calls };
}

function menuItemLabels() {
  return screen
    .getAllByRole("menuitem")
    .map((item) => item.textContent?.trim() ?? "");
}

describe("GoalRowMenu", () => {
  it("renders expected items in spec order per goal and omits inapplicable items", async () => {
    await signInAs("user-alex");
    setupHarness();

    // sort_retained_mail: Order coverage
    const sortRender = render(
      <GoalRowMenu
        goal={makeGoal("sort_retained_mail")}
        source={makeSource({ label: "Alex · Saved mail" })}
        account={null}
      />,
      { wrapper: harness!.wrapper },
    );
    const sortTrigger = screen.getByRole("button", {
      name: "Actions for Alex · Saved mail",
    });
    expect(sortTrigger.className).toContain("size-(--control-height-xs)");
    expect(sortTrigger.className).toContain("2.75rem");
    fireEvent.click(sortTrigger);
    expect(menuItemLabels()).toEqual(["Order coverage"]);
    expect(
      screen.getByRole("menuitem", { name: "Order coverage" }),
    ).toHaveAttribute("href", "/system/background?view=mail");
    sortRender.unmount();

    // import_order_email : View emails, Order coverage, Open account, LAST Import mail history
    const importRender = render(
      <GoalRowMenu
        goal={makeGoal("import_order_email")}
        source={makeSource()}
        account={makeAccount()}
      />,
      { wrapper: harness!.wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer · Alex" }),
    );
    expect(menuItemLabels()).toEqual([
      "View emails",
      "Order coverage",
      "Open account",
      "Import mail history",
    ]);
    const viewEmailsHref = screen
      .getByRole("menuitem", { name: "View emails" })
      .getAttribute("href");
    expect(viewEmailsHref).not.toBeNull();
    const viewEmailsUrl = new URL(viewEmailsHref!, "http://cubby.test");
    expect(viewEmailsUrl.pathname).toBe("/emails");
    expect(
      emailEntitySearch.schema.parse(defaultParseSearch(viewEmailsUrl.search)),
    ).toMatchObject({
      importAccountId: ACCT_ALEX,
    });
    expect(viewEmailsUrl.searchParams.has("vendorAccountId")).toBe(false);
    expect(viewEmailsUrl.searchParams.has("classification")).toBe(false);
    expect(viewEmailsUrl.searchParams.has("linked")).toBe(false);
    expect(
      screen.getByRole("menuitem", { name: "Order coverage" }),
    ).toHaveAttribute(
      "href",
      `/system/background?view=mail&account=${ACCT_ALEX}`,
    );
    expect(
      screen.getByRole("menuitem", { name: "Open account" }),
    ).toHaveAttribute("href", `/${ACCT_ALEX}`);
    importRender.unmount();

    // import_order_email (another member's account): the same actions, since members share permissions
    const otherImportRender = render(
      <GoalRowMenu
        goal={makeGoal("import_order_email")}
        source={makeSource({ memberShortcode: SAM })}
        account={makeAccount({
          vendorAccountId: ACCT_SAM,
          memberShortcode: SAM,
          label: "Example Grocer · Sam",
        })}
      />,
      { wrapper: harness!.wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer · Sam" }),
    );
    expect(menuItemLabels()).toEqual([
      "View emails",
      "Order coverage",
      "Open account",
      "Import mail history",
    ]);
    const otherViewEmailsUrl = new URL(
      screen
        .getByRole("menuitem", { name: "View emails" })
        .getAttribute("href")!,
      "http://cubby.test",
    );
    expect(otherViewEmailsUrl.pathname).toBe("/emails");
    expect(
      emailEntitySearch.schema.parse(
        defaultParseSearch(otherViewEmailsUrl.search),
      ),
    ).toMatchObject({
      importAccountId: ACCT_SAM,
    });
    otherImportRender.unmount();

    // itemize_purchases : Fill gaps, Open account
    const itemizeRender = render(
      <GoalRowMenu
        goal={makeGoal("itemize_purchases")}
        source={makeSource()}
        account={makeAccount()}
      />,
      { wrapper: harness!.wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer · Alex" }),
    );
    expect(menuItemLabels()).toEqual(["Fill gaps", "Open account"]);
    itemizeRender.unmount();

    // match_payments (known vendor): View charges, Open vendor
    const chargesKnownRender = render(
      <GoalRowMenu
        goal={makeGoal("match_payments")}
        source={makeSource()}
        account={makeAccount({
          vendorAccountId: null,
          vendorId: VEN_GROCER,
          label: "Example Grocer",
          memberShortcode: ALEX,
          measures: {
            kind: "charges",
            charges: 3,
            totalCents: 4200,
            merchant: "Acme, Inc.",
          },
        })}
      />,
      { wrapper: harness!.wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer" }),
    );
    expect(menuItemLabels()).toEqual(["View charges", "Open vendor"]);
    const knownChargesHref = screen
      .getByRole("menuitem", { name: "View charges" })
      .getAttribute("href");
    expect(knownChargesHref).not.toBeNull();
    const knownUrl = new URL(knownChargesHref!, "http://cubby.test");
    expect(knownUrl.pathname).toBe("/financial-transactions");
    expect(
      txEntitySearch.schema.parse(defaultParseSearch(knownUrl.search)),
    ).toMatchObject({
      unmatchedPurchaseCharge: "true",
      merchantExact: "Acme\\, Inc.",
      accountOwner: ALEX,
    });
    expect(
      screen.getByRole("menuitem", { name: "Open vendor" }),
    ).toHaveAttribute("href", `/${VEN_GROCER}`);
    chargesKnownRender.unmount();

    // match_payments (null merchant, unowned account): View charges only, explicit missing-merchant sentinel
    const chargesUnknownRender = render(
      <GoalRowMenu
        goal={makeGoal("match_payments")}
        source={makeSource({ memberShortcode: null })}
        account={makeAccount({
          vendorAccountId: null,
          vendorId: null,
          label: "Unknown merchant",
          memberShortcode: null,
          measures: {
            kind: "charges",
            charges: 2,
            totalCents: 1900,
            merchant: null,
          },
        })}
      />,
      { wrapper: harness!.wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Unknown merchant" }),
    );
    expect(menuItemLabels()).toEqual(["View charges"]);
    const unknownChargesHref = screen
      .getByRole("menuitem", { name: "View charges" })
      .getAttribute("href");
    const unknownUrl = new URL(unknownChargesHref!, "http://cubby.test");
    expect(unknownUrl.pathname).toBe("/financial-transactions");
    expect(
      txEntitySearch.schema.parse(defaultParseSearch(unknownUrl.search)),
    ).toMatchObject({
      unmatchedPurchaseCharge: "true",
      merchantExact: FILTER_NONE,
      accountOwner: FILTER_NONE,
    });
    chargesUnknownRender.unmount();

    // research_products: Open account
    const researchRender = render(
      <GoalRowMenu
        goal={makeGoal("research_products")}
        source={makeSource()}
        account={makeAccount()}
      />,
      { wrapper: harness!.wrapper },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer · Alex" }),
    );
    expect(menuItemLabels()).toEqual(["Open account"]);
    expect(
      screen.getByRole("menuitem", { name: "Open account" }),
    ).toHaveAttribute("href", `/${ACCT_ALEX}`);
    researchRender.unmount();

    // Missing vendorAccountId or unrelated goal: renders nothing
    const noAccountRender = render(
      <GoalRowMenu
        goal={makeGoal("itemize_purchases")}
        source={makeSource()}
        account={makeAccount({ vendorAccountId: null })}
      />,
      { wrapper: harness!.wrapper },
    );
    expect(noAccountRender.container).toBeEmptyDOMElement();
    noAccountRender.unmount();

    const nonTableGoalRender = render(
      <GoalRowMenu
        goal={makeGoal("nutrition")}
        source={makeSource()}
        account={makeAccount()}
      />,
      { wrapper: harness!.wrapper },
    );
    expect(nonTableGoalRender.container).toBeEmptyDOMElement();
    nonTableGoalRender.unmount();
  });

  it("mounts no queries or dialogs at rest for closed rows", () => {
    const { calls } = setupHarness();
    // Clear cached roster so any premature query would fire immediately.
    harness!.queryClient.clear();

    render(
      <>
        <GoalRowMenu
          goal={makeGoal("import_order_email")}
          source={makeSource()}
          account={makeAccount()}
        />
        <GoalRowMenu
          goal={makeGoal("itemize_purchases")}
          source={makeSource()}
          account={makeAccount()}
        />
      </>,
      { wrapper: harness!.wrapper },
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("opens Fill gaps dialog from menu, requires confirmation, cancels cleanly, and never bubbles clicks to the row", async () => {
    await signInAs("user-alex");
    const { calls } = setupHarness();
    const rowClick = vi.fn();

    render(
      <table>
        <tbody>
          <tr onClick={rowClick}>
            <td>
              <GoalRowMenu
                goal={makeGoal("itemize_purchases")}
                source={makeSource()}
                account={makeAccount()}
              />
            </td>
          </tr>
        </tbody>
      </table>,
      { wrapper: harness!.wrapper },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer · Alex" }),
    );
    expect(rowClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("menuitem", { name: "Fill gaps" }));
    expect(rowClick).not.toHaveBeenCalled();

    const dialog = within(
      await screen.findByRole("dialog", { name: "Reconcile account" }),
    );
    expect(dialog.getByRole("radio", { name: "Fill gaps" })).toBeChecked();
    // Opening the dialog must never start work before confirmation.
    expect(
      calls.filter((call) => call.operation === run.startRepair.id),
    ).toHaveLength(0);

    // Cancelling closes without starting work and without bubbling to the row.
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      calls.filter((call) => call.operation === run.startRepair.id),
    ).toHaveLength(0);
    expect(rowClick).not.toHaveBeenCalled();

    // Reopening and confirming submits the repair run.
    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer · Alex" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Fill gaps" }));
    const confirmDialog = within(
      await screen.findByRole("dialog", { name: "Reconcile account" }),
    );
    fireEvent.click(
      confirmDialog.getByRole("button", { name: "Start reconciliation" }),
    );

    await waitFor(() =>
      expect(
        calls.filter((call) => call.operation === run.startRepair.id),
      ).toHaveLength(1),
    );
    expect(
      calls.find((call) => call.operation === run.startRepair.id)?.input,
    ).toEqual({
      vendorAccountShortcode: ACCT_ALEX,
      mode: "repair",
      reconciliation: { mode: "fill_gaps" },
    });
    expect(rowClick).not.toHaveBeenCalled();
  });

  it("opens Import mail history dialog with paid-AI warning, requires confirmation, and does not start when cancelled", async () => {
    await signInAs("user-alex");
    const { calls } = setupHarness();
    const rowClick = vi.fn();

    render(
      <table>
        <tbody>
          <tr onClick={rowClick}>
            <td>
              <GoalRowMenu
                goal={makeGoal("import_order_email")}
                source={makeSource()}
                account={makeAccount()}
              />
            </td>
          </tr>
        </tbody>
      </table>,
      { wrapper: harness!.wrapper },
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Actions for Example Grocer · Alex" }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Import mail history" }),
    );
    expect(rowClick).not.toHaveBeenCalled();

    const dialogEl = await screen.findByRole("dialog", {
      name: "Import mail history",
    });
    expect(dialogEl).toHaveTextContent("Automatic imports keep running.");
    expect(dialogEl).toHaveTextContent("Paid AI uses the household budget.");
    const dialog = within(dialogEl);
    await dialog.findByText("Example Inbox");
    expect(
      calls.filter(
        (call) => call.operation === purchaseImport.controlledMailImport.id,
      ),
    ).toHaveLength(0);

    // Cancelling starts nothing and does not bubble to the row.
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      calls.filter(
        (call) => call.operation === purchaseImport.controlledMailImport.id,
      ),
    ).toHaveLength(0);
    expect(rowClick).not.toHaveBeenCalled();
  });

  it("renders importAccountId on the emails filter bar as a removable chip showing the account name", async () => {
    const queryClient = await metadataQueryClient();
    const emailSpecs = getEntityFilters(queryClient, "email");
    const importSpec = emailSpecs.find(
      (spec) => spec.columnId === "importAccountId",
    );
    expect(importSpec).toBeDefined();
    expect(importSpec?.referenceEntity).toBe("vendorAccount");

    const optionsKey = referenceFilterOptionsKey(importSpec!);
    expect(optionsKey).toBe("reference:vendorAccount:importAccountId");

    const onSearchChange = vi.fn();
    render(
      <ManifestFilterBar
        specs={emailSpecs}
        search={importEmailsSearch(ACCT_ALEX)}
        filterOptions={{
          [optionsKey!]: {
            options: [{ value: ACCT_ALEX, label: "Example Grocer · Alex" }],
            onActivate: () => {},
            isLoading: false,
          },
        }}
        onSearchChange={onSearchChange}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: "Import account: Example Grocer · Alex",
      }),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Clear Import account filter" }),
    );
    await waitFor(() =>
      expect(onSearchChange).toHaveBeenCalledWith(
        expect.objectContaining({ importAccountId: undefined }),
      ),
    );
  });
});
