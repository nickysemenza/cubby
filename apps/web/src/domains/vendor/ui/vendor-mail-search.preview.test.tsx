import {
  type VendorMailSearch,
  vendorMailSearch,
  vendorMailSearchNotice,
} from "@cubby/schemas/mail-coverage";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { testDetailPresentation } from "~/entity/entity-detail/page/detail-presentation.fixtures";
import { RecordPageBody } from "~/entity/entity-detail/page/record-page-body";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { recordPageActionStates } from "~/server/generic/actions/entity-action-states";

installFeatures();
await ensureAllEntityWebPlugins();

const VENDOR = testShortcode("vendor", "mail-search");
const ALEX = testShortcode("ledgerParty", "mail-search-alex");
const SAM = testShortcode("ledgerParty", "mail-search-sam");
const RUN = testShortcode("run", "mail-search");
// Provider account IDs, which the page must never show.
const ALEX_MAILBOX = "100000000000000000001";
const SAM_MAILBOX = "100000000000000000002";
const QUERIES = [
  "from:fixture-hardware.example",
  "from:orders@fixture.example",
];

const capture: string | undefined = import.meta.env.VITE_MAIL_SEARCH_CAPTURE;

/** Waits out the dialog's opening transition, so a capture shows it at rest. */
const settled = (dialog: HTMLElement) =>
  waitFor(() => {
    if (
      getComputedStyle(dialog).opacity !== "1" ||
      dialog.getBoundingClientRect().bottom > window.innerHeight + 1
    )
      throw new Error("The dialog is still opening");
  });

const search = (
  overrides: { sam?: object; samRow?: object } = {},
): VendorMailSearch => {
  const row = {
    vendorId: VENDOR,
    vendorName: "Fixture Hardware",
    searchTerms: ["fixture-hardware.example", "orders@fixture.example"],
    searchesTotal: 2,
    queue: { state: "idle", position: null, runId: null, reason: null },
    controlledRun: null,
  };
  return vendorMailSearch.parse({
    notice: null,
    mailboxes: [
      {
        mailboxId: ALEX_MAILBOX,
        memberId: ALEX,
        memberName: "Alex Example",
        label: "Alex Example · Gmail",
        enabled: true,
        isSelf: true,
        canControl: true,
      },
      {
        mailboxId: SAM_MAILBOX,
        memberId: SAM,
        memberName: "Sam Example",
        label: "Sam Example · Gmail",
        enabled: true,
        isSelf: false,
        canControl: true,
        ...overrides.sam,
      },
    ],
    rows: [
      {
        ...row,
        key: `${VENDOR}/${ALEX_MAILBOX}`,
        mailboxId: ALEX_MAILBOX,
        memberId: ALEX,
        state: "matches_found",
        searchesCompleted: 2,
        lastSearchedAt: "2026-12-28T16:00:00Z",
        scanned: 19,
        unlinkedOrderEmails: 3,
        searches: QUERIES.map((query, index) => ({
          query,
          state: "complete",
          completedAt: "2026-12-28T16:00:00Z",
          runId: null,
          emailCount: 9 + index,
        })),
      },
      {
        ...row,
        key: `${VENDOR}/${SAM_MAILBOX}`,
        mailboxId: SAM_MAILBOX,
        memberId: SAM,
        state: "not_started",
        searchesCompleted: 0,
        lastSearchedAt: null,
        scanned: 0,
        unlinkedOrderEmails: 0,
        searches: QUERIES.map((query) => ({
          query,
          state: "not_started",
          completedAt: null,
          runId: null,
          emailCount: null,
        })),
        ...overrides.samRow,
      },
    ],
  });
};

const activeRun = {
  controlledRun: {
    id: RUN,
    status: "running",
    queued: false,
    phase: "fetching",
    from: null,
    to: "2026-12-30",
    imports: {
      running: 0,
      paused: 0,
      needsReview: 0,
      failed: 0,
      completed: 0,
    },
  },
};

describe("Vendor Mail search", () => {
  let harness: ReturnType<typeof createEditorBrowserTestHarness>;
  let restore: () => void;
  let answer: VendorMailSearch;
  let imports: unknown[];

  beforeEach(() => {
    harness = createEditorBrowserTestHarness();
    imports = [];
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "purchaseImport.vendorMailSearch")
        return { ok: true, data: answer };
      if (operation === "purchaseImport.controlledMailImport") {
        imports.push(input);
        return { ok: true, data: { run: RUN, state: "queued" } };
      }
      return new Promise<never>(() => {});
    });
  });
  afterEach(() => {
    restore();
    harness.dispose();
    document.documentElement.dataset.theme = "light";
  });

  const open = async (data: VendorMailSearch) => {
    answer = data;
    const record = mock(getEntityDetailOutputSchema("vendor"), {
      seed: 7,
      overrides: {
        id: VENDOR,
        name: "Fixture Hardware",
        displayFallbacks: [],
        attachments: [],
        displayCover: { image: null, count: 0, coverMode: "auto" },
      },
    });
    const withActions = Object.assign(record, {
      actions: recordPageActionStates("vendor", record),
    });
    render(
      <div className="min-h-screen bg-canvas text-foreground">
        <RecordPageBody
          entity="vendor"
          record={{
            ...withActions,
            presentation: testDetailPresentation(
              harness.queryClient,
              "vendor",
              withActions,
              "page",
            ),
          }}
          onEdit={() => {}}
          surface="page"
        />
      </div>,
      { wrapper: harness.wrapper },
    );
    (await screen.findByRole("button", { name: /Mail search/u })).click();
  };
  const mailboxRows = async () =>
    within(await screen.findByRole("list", { name: "Mail search by mailbox" }))
      .getAllByRole("listitem")
      .filter((row) => row.querySelector("[aria-expanded]"));

  it.each([
    { width: 1440, theme: "light" },
    { width: 1440, theme: "dark" },
    { width: 375, theme: "light" },
    { width: 375, theme: "dark" },
  ])(
    "shows one row per mailbox at $width in $theme",
    async ({ width, theme }) => {
      await page.viewport(width, 900);
      document.documentElement.dataset.theme = theme;
      await open(search());
      const [alex, sam, ...rest] = await mailboxRows();
      expect(rest).toEqual([]);
      expect(alex).toHaveTextContent("Alex Example");
      expect(alex).toHaveTextContent("2/2");
      expect(
        within(alex!)
          .getAllByRole("link")
          .map((link) => Number.parseInt(link.textContent, 10)),
      ).toEqual(expect.arrayContaining([19, 3]));
      expect(sam).toHaveTextContent("Never");
      const section = document.getElementById("mail-search")!;
      expect(section.textContent).not.toMatch(/1000000|UTC/u);
      expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth);
      if (capture) {
        await page.screenshot({
          element: section,
          path: `${capture}-${width}-${theme}.png`,
        });
        within(alex!)
          .getByRole("button", { name: /^Searches in/u })
          .click();
        await screen.findByRole("region", { name: /^Searches in/u });
        await page.screenshot({
          element: section,
          path: `${capture}-${width}-${theme}-open.png`,
        });
        within(alex!)
          .getByRole("button", { name: /^Search and/u })
          .click();
        const dialog = await screen.findByRole("dialog", {
          name: "Search and import",
        });
        await settled(dialog);
        await page.screenshot({
          element: dialog,
          path: `${capture}-${width}-${theme}-import.png`,
        });
      }
    },
  );

  it("lists a mailbox's searches and starts an import from the keyboard", async () => {
    await page.viewport(1440, 900);
    await open(search());
    const [alex] = await mailboxRows();
    within(alex!)
      .getByRole("button", { name: "Searches in Alex Example · Gmail" })
      .focus();
    await userEvent.keyboard("{Enter}");
    const searches = await screen.findByRole("region", {
      name: "Searches in Alex Example · Gmail",
    });
    expect(searches).toHaveTextContent(QUERIES[0]);
    expect(searches).toHaveTextContent("10 emails");

    const action = within(alex!).getByRole("button", {
      name: "Search and import from Alex Example · Gmail",
    });
    action.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", {
      name: "Search and import",
    });
    within(dialog).getByRole("button", { name: "Import" }).click();
    await waitFor(() =>
      expect(imports).toEqual([
        expect.objectContaining({ mailboxId: ALEX_MAILBOX, vendorId: VENDOR }),
      ]),
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(action).toHaveFocus());
  });

  it("says who can run a mailbox this member can't", async () => {
    await open(search({ sam: { canControl: false } }));
    const [alex, sam] = await mailboxRows();
    expect(sam).toHaveTextContent(
      "Only Sam Example can search or run imports on this mailbox.",
    );
    const action = { name: /^Search and import/u };
    expect(within(sam!).queryByRole("button", action)).toBeNull();
    await waitFor(() =>
      expect(within(alex!).getByRole("button", action)).toBeVisible(),
    );
  });

  it("shows an active import's status and Run, even with import off", async () => {
    await open(search({ sam: { enabled: false }, samRow: activeRun }));
    const [, sam] = await mailboxRows();
    expect(sam).not.toHaveTextContent("Import off");
    expect(
      within(sam!)
        .getAllByRole("link")
        .some((link) => link.getAttribute("href")?.includes(RUN)),
    ).toBe(true);
  });

  it("explains a Vendor with no search terms", async () => {
    await open({ notice: "no_search_terms", mailboxes: [], rows: [] });
    const section = document.getElementById("mail-search")!;
    await waitFor(() =>
      expect(section).toHaveTextContent(vendorMailSearchNotice.no_search_terms),
    );
    expect(within(section).queryByRole("list")).toBeNull();
  });
});
