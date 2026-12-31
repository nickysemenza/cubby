import type {
  EntityReportOut,
  ReportCommand,
} from "@cubby/schemas/entity-report";
import { shortcode } from "@cubby/schemas/identifiers";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import {
  referenceTitleQueryOptions,
  type ReferenceTitle,
} from "~/entity/components/ref-link/reference-title";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import {
  invalidateOperationTags,
  matchesDatabaseChanges,
} from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import { DetailActionProvider } from "./detail-action-bar";
import { RecordsFigure, ReportFigure } from "./record-signals";
import { EntityReportSlot, ReportDetailActions } from "./report-slot";

installFeatures();

const RUN_ID = shortcode("RUN-4K7M");
const EMAIL_ID = shortcode("EML-4K7M");

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
let answer: (input: { cursor?: string }) => EntityReportOut;
const calls: Array<{ operation: string; input: unknown }> = [];

beforeEach(() => {
  harness = createBrowserTestHarness();
  calls.length = 0;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    calls.push({ operation, input });
    if (operation === "entityReport.get")
      return { ok: true, data: answer(input as { cursor?: string }) };
    if (operation === "entityReport.getMany")
      return {
        ok: true,
        data: {
          reports: (input as { slots: string[] }).slots.map((slot) => ({
            slot,
            report: answer({}),
          })),
        },
      };
    if (operation === "run.commitPrepared")
      return {
        ok: true,
        data: {
          runId: RUN_ID,
          operationId: "ignored",
          status: "running",
          items: [],
        },
      };
    throw new Error(`Unexpected operation: ${operation}`);
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  vi.unstubAllGlobals();
});

const row = (id: string, title: string, commands: ReportCommand[] = []) => ({
  entity: null,
  id: null,
  title,
  trailing: null,
  key: id,
  badges: [],
  lines: [],
  commands,
});

/** Pick a choose-mode option: Base UI Select commits a mouse click only
 * after a pointerdown on the row. */
async function choose(name: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name }));
  const row = await screen.findByRole("option", { name: option });
  fireEvent.pointerDown(row);
  fireEvent.click(row);
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name })).toHaveTextContent(option),
  );
}

describe("EntityReportSlot records", () => {
  it("retains a named connection's link and cover in any records cell", async () => {
    const cover = "https://example.org/cover.jpg";
    const source = {
      entityKind: "location",
      entityId: "LOC-4K7M",
      label: "Shelf",
    };
    const target = {
      entityKind: "product",
      entityId: "PRD-4K7M",
      label: "Ceramic pot",
      image: { url: cover },
    };
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation !== "entity.connectedRecords") throw new Error(operation);
      return {
        ok: true,
        data: {
          targetEntity: "product",
          totalCount: 1,
          items: [{ target, paths: [[source, target]], shortestHops: 1 }],
        },
      };
    });
    render(
      <RecordsFigure
        entity="location"
        id={source.entityId}
        viewKey="contents"
        part="context"
      />,
      { wrapper: harness.wrapper },
    );
    const link = await screen.findByRole("link", { name: target.label });
    expect(link.getAttribute("href")).toContain(target.entityId);
    expect(link.querySelector("[data-entity-pill] img")).toHaveAttribute(
      "src",
      cover,
    );
  });

  it("keeps named places, sellers and orders as links with their own cover in the overview", async () => {
    const cover =
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    const records = [
      { entity: "location", id: "LOC-4K7M", title: "Storage bin" },
      { entity: "vendor", id: "VEN-4K7M", title: "Test shop" },
      { entity: "purchase", id: "PUR-4K7M", title: "Order 123" },
    ];
    const slots = ["product.stock-summary", "product.sellers"] as const;
    restoreDispatch();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation !== "entityReport.getMany") throw new Error(operation);
      return {
        ok: true,
        data: {
          reports: slots.map((slot, i) => ({
            slot,
            report: {
              blocks: [
                ...(i === 0
                  ? [
                      {
                        kind: "stats",
                        figures: [
                          { label: "Stock", value: 1, format: "count" },
                        ],
                      },
                    ]
                  : []),
                ...(i === 0 ? records.slice(0, 1) : records.slice(1)).map(
                  (record) => ({
                    kind: "records",
                    rows: [{ ...record, imageUrl: cover, trailing: null }],
                    empty: "None",
                  }),
                ),
              ],
            },
          })),
        },
      };
    });
    const { container } = render(
      <>
        {slots.map((slot) => (
          <ReportFigure
            key={slot}
            id="PRD-4K7M"
            slot={slot}
            slots={[...slots]}
            part="context"
          />
        ))}
      </>,
      { wrapper: harness.wrapper },
    );
    for (const record of records) {
      const link = await screen.findByRole("link", { name: record.title });
      expect(link.getAttribute("href")).toContain(record.id);
      expect(
        container.querySelector(`a[href$="/${record.id}"] img[src="${cover}"]`),
      ).not.toBeNull();
    }
  });

  // Header promotion must not duplicate a diagnostic link or move operation-row commands.
  it("moves workflow controls to the detail action bar and removes them on unmount", async () => {
    answer = () => ({
      blocks: [
        {
          kind: "records",
          empty: "",
          rows: [
            {
              ...row("workflow", "Attempt 2"),
              externalLink: {
                label: "Open in Cloudflare",
                url: "https://example.test/workflows/fixture",
              },
            },
            row("operation", "Review operation", [
              {
                id: "retry-op",
                label: "Retry operation",
                prominent: false,
                confirm: null,
                inputs: [],
                request: {
                  kind: "operation",
                  operation: "purchaseImport.correctEmailRelevance",
                  body: {},
                },
              },
            ]),
          ],
        },
      ],
    });
    const view = render(
      <>
        <nav aria-label="Entity actions">
          <ReportDetailActions
            slot="run.live-progress"
            id={RUN_ID}
            status="completed"
          />
        </nav>
        <DetailActionProvider>
          <section aria-label="Progress">
            <EntityReportSlot slot="run.live-progress" id={RUN_ID} />
          </section>
        </DetailActionProvider>
      </>,
      { wrapper: harness.wrapper },
    );
    const link = await screen.findByRole("link", {
      name: "Open in Cloudflare",
    });
    const actionBar = screen.getByRole("navigation", {
      name: "Entity actions",
    });
    const progress = screen.getByRole("region", { name: "Progress" });
    expect(actionBar).toContainElement(link);
    expect(progress).not.toContainElement(link);
    const operationButton = screen.getByRole("button", {
      name: "Retry operation",
    });
    expect(progress).toContainElement(operationButton);
    expect(actionBar).not.toContainElement(operationButton);
    expect(link.querySelector("svg")).not.toBeNull();
    expect(
      screen.getAllByRole("link", { name: "Open in Cloudflare" }),
    ).toHaveLength(1);
    view.unmount();
    expect(
      screen.queryByRole("link", { name: "Open in Cloudflare" }),
    ).toBeNull();
  });

  // A ledger row's state stays readable without color, a failure keeps its raw diagnostic in
  // full, and a command that needs input opens only for the row it belongs to.
  it("lays a ledger block out with readable states and on-demand command input", async () => {
    answer = () => ({
      live: false,
      status: "completed",
      blocks: [
        {
          kind: "records",
          title: "Email pipeline",
          empty: "",
          rows: [
            {
              ...row("retrieved", "Retrieved"),
              lines: [
                { text: "Failed" },
                {
                  text: "503: upstream returned Service Unavailable",
                  tone: "muted",
                },
              ],
              state: { kind: "failed", label: "Failed" },
            },
            {
              ...row("review", "Member review", [
                {
                  id: "correct",
                  label: "Correct relevance",
                  prominent: false,
                  confirm: null,
                  inputs: [
                    {
                      kind: "choice",
                      key: "classification",
                      label: "Relevance",
                      options: [
                        { value: "related", label: "Related" },
                        { value: "uncertain", label: "Uncertain" },
                      ],
                      initial: "related",
                    },
                    {
                      kind: "text",
                      key: "reason",
                      label: "Reason",
                      initial: null,
                    },
                  ],
                  request: {
                    kind: "operation",
                    operation: "purchaseImport.correctEmailRelevance",
                    body: {
                      id: EMAIL_ID,
                      expectedChecksum: "a".repeat(64),
                      reviewedChecksum: "a".repeat(64),
                      classification: "related",
                      reason: "",
                    },
                  },
                },
              ]),
              state: { kind: "not_reached", label: "Not reached" },
            },
          ],
        },
      ],
    });
    render(<EntityReportSlot slot="email.review" id={EMAIL_ID} />, {
      wrapper: harness.wrapper,
    });
    expect(
      await screen.findByText("503: upstream returned Service Unavailable"),
    ).toBeVisible();
    expect(screen.getByText("Not reached")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Reason" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Correct relevance…" }));
    expect(screen.getByRole("textbox", { name: "Reason" })).toBeVisible();
    expect(screen.getByRole("group", { name: "Relevance" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox", { name: "Reason" })).toBeNull();
  });

  it("links grouped event references and keeps raw diagnostics verbatim", async () => {
    const suffix = `${"a".repeat(64)}:0123456789abcdef`;
    const eventText = `12:21:00 PM · commit:EXP-4K7M:${suffix}\n12:22:00 PM · commit:EXP-4K7N:${suffix}`;
    const diagnostic = '{\n  "record": "EXP-4K7M"\n}';
    for (const [id, title] of [
      ["EXP-4K7M", "Test paint"],
      ["EXP-4K7N", "Test primer"],
    ] as const) {
      harness.queryClient.setQueryData(
        referenceTitleQueryOptions("expense", id).queryKey,
        (): ReferenceTitle => ({
          title,
          emoji: null,
          qualifier: null,
          fact: null,
        }),
      );
    }
    answer = () => ({
      blocks: [
        {
          kind: "records",
          presentation: "timeline",
          empty: "",
          rows: [
            {
              ...row("event", "Commit"),
              trailing: "×2",
              detail: { label: "2 events", text: eventText },
            },
            {
              ...row("failure", "Failed commit"),
              detail: { label: "Diagnostics", text: diagnostic },
            },
          ],
        },
      ],
    });
    const { container } = render(
      <EntityReportSlot slot="run.import-timeline" id={RUN_ID} />,
      { wrapper: harness.wrapper },
    );
    fireEvent.click(await screen.findByRole("button", { name: "2 events" }));
    fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));

    const paint = await screen.findByRole("link", { name: "Test paint" });
    const primer = screen.getByRole("link", { name: "Test primer" });
    expect(paint).toHaveAttribute("href", "/finance/expenses/EXP-4K7M");
    expect(primer).toHaveAttribute("href", "/finance/expenses/EXP-4K7N");
    const events = paint.closest("pre");
    expect(events).toHaveAttribute("title", eventText);
    expect(events?.textContent).toBe(
      `12:21:00 PM · commit:Test paint:${suffix}\n12:22:00 PM · commit:Test primer:${suffix}`,
    );
    const raw = [...container.querySelectorAll("pre")].find(
      (block) => block.textContent === diagnostic,
    );
    expect(raw).toBeVisible();
    expect(raw?.querySelector("a")).toBeNull();
  });

  it("draws a table with column headings, row links and a truncation notice", async () => {
    answer = () => ({
      blocks: [
        {
          kind: "table",
          title: "Attribution gaps",
          columns: ["Issue", "Amount", "Records"],
          rows: [
            {
              id: "g1",
              cells: ["Some funding is unattributed", "$40.00", "EXP-4K7M"],
            },
            {
              id: "g2",
              cells: ["Sub-project spend", "$5.00", ""],
              ref: { entity: "project", id: "PRJ-4K7M" },
            },
          ],
          truncated: true,
        },
      ],
    });
    harness.queryClient.setQueryData(
      referenceTitleQueryOptions("expense", "EXP-4K7M").queryKey,
      (): ReferenceTitle => ({
        title: "Test paint",
        emoji: null,
        qualifier: null,
        fact: null,
      }),
    );
    render(<EntityReportSlot slot="project.contribution" id="PRJ-4K7N" />, {
      wrapper: harness.wrapper,
    });
    const table = await screen.findByRole("region", {
      name: "Attribution gaps",
    });
    expect(
      screen.getAllByRole("columnheader").map((cell) => cell.textContent),
    ).toEqual(["Issue", "Amount", "Records"]);
    expect(
      await screen.findByRole("link", { name: "Test paint" }),
    ).toHaveAttribute("href", "/finance/expenses/EXP-4K7M");
    expect(
      screen.getByRole("link", { name: "Sub-project spend" }),
    ).toHaveAttribute("href", "/projects/PRJ-4K7M");
    expect(table).toHaveTextContent("Showing the first rows only.");
  });

  describe("a table that is its section's list", () => {
    const listTable = (): EntityReportOut => ({
      blocks: [
        {
          kind: "table",
          columns: ["Seller", "Type", "Price", "Unit price"],
          rows: Array.from({ length: 12 }, (_, index) => ({
            id: `row-${index}`,
            cells: [
              index === 1 ? "No seller" : `Synthetic seller ${index}`,
              index === 0 ? "Paid, also seen" : "Paid",
              "$4.00",
              "$2/oz",
            ],
            ref: { entity: "expense", id: `EXP-4K${index + 10}` },
            presentation: {
              "0": {
                kind: "records" as const,
                records:
                  index === 1
                    ? []
                    : [
                        {
                          label: `Synthetic seller ${index}`,
                          ref: { entity: "vendor", id: "VEN-4K7M" },
                        },
                      ],
              },
              "1": {
                kind: "records" as const,
                records: [
                  {
                    label: "Paid",
                    ref: { entity: "expense", id: `EXP-4K${index + 10}` },
                  },
                  ...(index === 0
                    ? [
                        {
                          label: "Seen",
                          ref: { entity: "price", id: "PRC-4K7M" },
                        },
                      ]
                    : []),
                ],
              },
              "3": { kind: "figure" as const },
            },
            compact: {
              value: "$2/oz",
              detail: [index === 0 ? "Paid, also seen" : "Paid", "$4 for 2 oz"],
            },
          })),
          footer: { label: "Average of 12", value: "$2/oz" },
          holdsRows: true,
        },
      ],
    });
    const props = { slot: "product.prices", id: "PRD-4K7M" } as const;
    const opens = (scope: HTMLElement) =>
      within(scope)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]);

    it("opens the record each cell names and closes with its footer", async () => {
      answer = listTable;
      const { rerender } = render(<EntityReportSlot {...props} limit={6} />, {
        wrapper: harness.wrapper,
      });
      expect(
        opens(await screen.findByRole("row", { name: /Synthetic seller 0/u })),
      ).toEqual([
        ["Synthetic seller 0", "/vendors/VEN-4K7M"],
        ["Paid", "/finance/expenses/EXP-4K10"],
        ["Seen", "/prices/PRC-4K7M"],
      ]);
      // A row that names no seller has nothing to open there.
      expect(opens(screen.getByRole("row", { name: /No seller/u }))).toEqual([
        ["Paid", "/finance/expenses/EXP-4K11"],
      ]);
      // The overview holds rows back; the average still speaks for all of them.
      expect(screen.getAllByText("$4.00")).toHaveLength(6);
      expect(screen.getByText("Showing 6 of 12")).toBeInTheDocument();
      expect(
        within(screen.getByRole("row", { name: /Average of 12/u }))
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      ).toEqual(["Average of 12", "", "", "$2/oz"]);

      rerender(<EntityReportSlot {...props} />);
      expect(screen.getAllByText("$4.00")).toHaveLength(12);
    });

    it("draws two-line rows on a phone that open their main record", async () => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn(() => ({
          matches: true,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      );
      answer = listTable;
      render(<EntityReportSlot {...props} limit={6} />, {
        wrapper: harness.wrapper,
      });
      const list = await screen.findByTestId("phone-rows");
      const [folded, noSeller] = within(list).getAllByRole("listitem");
      expect(folded?.textContent).toMatch(/\$2\/oz/u);
      expect(folded?.textContent).toMatch(/Paid, also seen.*\$4 for 2 oz/u);
      expect(opens(folded!)).toEqual([
        ["Synthetic seller 0", "/finance/expenses/EXP-4K10"],
        ["Seen", "/prices/PRC-4K7M"],
      ]);
      expect(opens(noSeller!)).toEqual([
        ["No seller", "/finance/expenses/EXP-4K11"],
      ]);
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
      expect(screen.getByText("Showing 6 of 12")).toBeInTheDocument();
      expect(screen.getByText("Average of 12")).toBeInTheDocument();
    });
  });

  it("pages a report with the server's cursor and stacks the rows", async () => {
    answer = ({ cursor }) => ({
      live: false,
      status: "completed",
      blocks: [
        {
          kind: "records",
          empty: "",
          rows: [
            row(cursor ? "call-2" : "call-1", cursor ? "second" : "first"),
          ],
        },
      ],
      nextCursor: cursor ? undefined : "cursor-2",
    });
    render(<EntityReportSlot slot="run.ai-usage" id={RUN_ID} />, {
      wrapper: harness.wrapper,
    });
    expect(await screen.findByText("first")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("second")).toBeInTheDocument();
    expect(screen.getByText("first")).toBeInTheDocument();
    expect(calls.at(-1)?.input).toEqual({
      slot: "run.ai-usage",
      scope: { kind: "record", id: RUN_ID },
      cursor: "cursor-2",
    });
    expect(
      screen.queryByRole("button", { name: "Load more" }),
    ).not.toBeInTheDocument();
  });

  describe("a records block with a form", () => {
    const choice = {
      id: "o1/l1",
      label: "Product decision for Item l1",
      required: true,
      options: [
        {
          id: "existing",
          label: "Use an existing Product",
          pick: { entity: "product", label: "Product for Item l1" },
        },
        { id: "new", label: "Create a new Product" },
        {
          id: "unresolved",
          label: "Leave Product unresolved",
          text: { label: "Reason for leaving Item l1 unresolved" },
        },
      ],
      suggestions: [
        {
          optionId: "existing",
          entity: "product",
          id: "PRD-4K7M",
          name: "Exact thing",
          label: "Use Exact thing",
          badges: ["Exact identifier"],
        },
        {
          optionId: "existing",
          entity: "product",
          id: "PRD-8N2R",
          name: "Other exact thing",
          label: "Use Other exact thing",
          badges: ["Exact identifier"],
        },
      ],
    };
    const prepared = (disabledReason: string | null): EntityReportOut => ({
      live: true,
      status: "running",
      blocks: [
        {
          kind: "records",
          empty: "",
          rows: [{ ...row("line:o1:l1", "Item l1"), choice }],
          form: {
            choices: [
              {
                id: "trade",
                label: "Trade for imported expenses",
                required: true,
                options: [
                  { id: "other", label: "Other" },
                  { id: "plumbing", label: "Plumbing" },
                ],
              },
            ],
            note: "Approval imports the prepared orders and expenses.",
            noun: "Product decision",
            completeText: "All Product decisions reviewed.",
            disabledReason,
            doneText: "Prepared import approved and committed.",
            command: {
              id: "commit:prepare-1",
              label: "Approve and import",
              prominent: true,
              confirm: "Import 1 prepared order?",
              request: {
                kind: "commit-prepared",
                runId: RUN_ID,
                prepareOperationId: "prepare-1",
                tradeChoiceId: "trade",
                lines: [
                  {
                    choiceId: "o1/l1",
                    stableOrderId: "o1",
                    stableLineId: "l1",
                  },
                ],
              },
            },
          },
        },
      ],
    });

    it("stays disabled until the decision and the trade are answered, then sends the assembled body", async () => {
      answer = () => prepared(null);
      render(
        <EntityReportSlot slot="run.import-prepared-orders" id={RUN_ID} />,
        { wrapper: harness.wrapper },
      );
      const approve = await screen.findByRole("button", {
        name: "Approve and import",
      });
      expect(approve).toBeDisabled();
      expect(
        screen.getByText(/1 Product decision remaining\./),
      ).toBeInTheDocument();
      await choose("Trade for imported expenses", "Plumbing");
      expect(approve).toBeDisabled();
      // Conflicting exact matches require an explicit choice, including the second candidate.
      fireEvent.click(
        screen.getByRole("button", { name: "Use Other exact thing" }),
      );
      expect(approve).toBeEnabled();
      expect(
        screen.getByText(/All Product decisions reviewed\./),
      ).toBeInTheDocument();
      fireEvent.click(approve);
      expect(
        calls.some((call) => call.operation === "run.commitPrepared"),
      ).toBe(false);
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", {
          name: "Approve and import",
        }),
      );
      expect(
        await screen.findByText("Prepared import approved and committed."),
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(
          calls.find((call) => call.operation === "run.commitPrepared")?.input,
        ).toEqual({
          runId: RUN_ID,
          operationId: expect.any(String),
          prepareOperationId: "prepare-1",
          defaultTrade: "plumbing",
          resolutions: [
            {
              stableOrderId: "o1",
              stableLineId: "l1",
              resolution: { kind: "existing", productId: "PRD-8N2R" },
            },
          ],
        }),
      );
    });

    it("asks for a written reason before an unresolved decision counts", async () => {
      answer = () => prepared(null);
      render(
        <EntityReportSlot slot="run.import-prepared-orders" id={RUN_ID} />,
        { wrapper: harness.wrapper },
      );
      await screen.findByRole("button", { name: "Approve and import" });
      await choose("Trade for imported expenses", "Other");
      await choose("Product decision for Item l1", "Leave Product unresolved");
      expect(
        screen.getByRole("button", { name: "Approve and import" }),
      ).toBeDisabled();
      fireEvent.change(
        screen.getByLabelText("Reason for leaving Item l1 unresolved"),
        { target: { value: "Cannot tell which" } },
      );
      expect(
        screen.getByRole("button", { name: "Approve and import" }),
      ).toBeEnabled();
    });

    it("says why instead of doing nothing when the answers cannot become a body", async () => {
      answer = () => prepared(null);
      render(
        <EntityReportSlot slot="run.import-prepared-orders" id={RUN_ID} />,
        { wrapper: harness.wrapper },
      );
      await screen.findByRole("button", { name: "Approve and import" });
      await choose("Trade for imported expenses", "Other");
      await choose("Product decision for Item l1", "Leave Product unresolved");
      fireEvent.change(
        screen.getByLabelText("Reason for leaving Item l1 unresolved"),
        { target: { value: "x".repeat(1_001) } },
      );
      expect(
        screen.getByRole("button", { name: "Approve and import" }),
      ).toBeDisabled();
      expect(screen.getByText(/An answer cannot be sent/)).toBeInTheDocument();
    });

    it("keeps answers when a second batch appears and retitles the first", async () => {
      let batches = 1;
      answer = () => {
        const first = prepared(null);
        const [block] = first.blocks;
        if (batches === 1 || block?.kind !== "records") return first;
        return {
          ...first,
          blocks: [
            { ...block, title: "Prepared batch 1" },
            {
              ...block,
              title: "Prepared batch 2",
              rows: [row("line:o9:l9", "Item second")],
              form: block.form && {
                ...block.form,
                command: { ...block.form.command, id: "commit:prepare-2" },
              },
            },
          ],
        };
      };
      render(
        <EntityReportSlot slot="run.import-prepared-orders" id={RUN_ID} />,
        { wrapper: harness.wrapper },
      );
      await screen.findByRole("button", { name: "Approve and import" });
      await choose("Product decision for Item l1", "Create a new Product");
      batches = 2;
      await screen.findByText("Item second", {}, { timeout: 8_000 });
      expect(
        screen.getByRole("combobox", { name: "Product decision for Item l1" }),
      ).toHaveTextContent("Create a new Product");
    }, 15_000);

    it("shows the server's reason instead of controls when approval is unavailable", async () => {
      answer = () => prepared("Prepared import approved and committed.");
      render(
        <EntityReportSlot slot="run.import-prepared-orders" id={RUN_ID} />,
        { wrapper: harness.wrapper },
      );
      expect(
        await screen.findByText("Prepared import approved and committed."),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Approve and import" }),
      ).not.toBeInTheDocument();
    });
  });

  describe("Purchase finance batch group", () => {
    const PURCHASE_ID = shortcode("PUR-4K7M");

    it("batches purchase finance slots into one getMany call without polling or runOnly invalidation", async () => {
      let invalidateCalls = 0;
      const unsubscribe = harness.queryClient
        .getQueryCache()
        .subscribe((event) => {
          if (event.type === "updated" && event.action.type === "invalidate") {
            invalidateCalls += 1;
          }
        });

      restoreDispatch();
      restoreDispatch = overrideOperationDispatch(async (operation, input) => {
        calls.push({ operation, input });
        if (operation === "entityReport.getMany") {
          const parsed = input as { slots: string[]; id: string };
          return {
            ok: true,
            data: {
              reports: parsed.slots.map((slot) => ({
                slot,
                report: {
                  // Even if a payload ever carried live/status, Purchase must not poll or invalidate runOnly.
                  live: true,
                  status: "completed",
                  blocks: [
                    {
                      kind: "note",
                      text: `Rendered ${slot}`,
                    },
                  ],
                },
              })),
            },
          };
        }
        if (operation === "entityReport.get") {
          const parsed = input as { slot: string };
          return {
            ok: true,
            data: {
              blocks: [{ kind: "note", text: `Rendered ${parsed.slot}` }],
            },
          };
        }
        throw new Error(`Unexpected operation: ${operation}`);
      });

      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        render(
          <>
            <ReportDetailActions
              slot="purchase.financial-settlement"
              id={PURCHASE_ID}
              status="pending"
            />
            <ReportDetailActions
              slot="purchase.reconciliation"
              id={PURCHASE_ID}
              status="pending"
            />
            <EntityReportSlot
              slot="purchase.financial-settlement"
              id={PURCHASE_ID}
              status="pending"
            />
            <EntityReportSlot
              slot="purchase.reconciliation"
              id={PURCHASE_ID}
              status="pending"
            />
            <EntityReportSlot
              slot="purchase.project-allocation"
              id={PURCHASE_ID}
              status="pending"
            />
          </>,
          { wrapper: harness.wrapper },
        );

        expect(
          await screen.findByText("Rendered purchase.financial-settlement"),
        ).toBeInTheDocument();
        expect(
          screen.getByText("Rendered purchase.reconciliation"),
        ).toBeInTheDocument();
        expect(
          screen.getByText("Rendered purchase.project-allocation"),
        ).toBeInTheDocument();

        // Advance past LIVE_REPORT_POLL_MS while mounted to prove Purchase never polls.
        await vi.advanceTimersByTimeAsync(3_500);

        const getManyCalls = calls.filter(
          (call) => call.operation === "entityReport.getMany",
        );
        expect(getManyCalls).toHaveLength(1);
        expect(getManyCalls[0]?.input).toEqual({
          slots: ["purchase.financial-settlement", "purchase.reconciliation"],
          id: PURCHASE_ID,
        });
        const getCalls = calls.filter(
          (call) => call.operation === "entityReport.get",
        );
        expect(getCalls).toHaveLength(1);
        expect(getCalls[0]?.input).toMatchObject({
          slot: "purchase.project-allocation",
          scope: { kind: "record", id: PURCHASE_ID },
        });
        expect(invalidateCalls).toBe(0);

        // Verify cache invalidation matches purchase changes and ignores unrelated purchases.
        const batchQuery = harness.queryClient
          .getQueryCache()
          .findAll()
          .find((q) => q.meta?.operation === "entityReport.getMany");
        expect(batchQuery).toBeDefined();
        expect(
          matchesDatabaseChanges({ purchase: [PURCHASE_ID] })(batchQuery!),
        ).toBe(true);
        expect(
          matchesDatabaseChanges({ purchase: [shortcode("PUR-8N2R")] })(
            batchQuery!,
          ),
        ).toBe(false);
        expect(matchesDatabaseChanges({ expense: null })(batchQuery!)).toBe(
          true,
        );

        // Explicit tag invalidation refetches the batched Purchase query cleanly.
        unsubscribe();
        await invalidateOperationTags(harness.queryClient, ripple.purchase);
        await waitFor(() =>
          expect(
            calls.filter((call) => call.operation === "entityReport.getMany"),
          ).toHaveLength(2),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
