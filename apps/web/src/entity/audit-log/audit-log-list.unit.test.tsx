import { auditLogListOut } from "@cubby/schemas/audit";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { auditEventSource } from "@cubby/schemas/event-source";
import { testShortcode } from "@cubby/schemas/testing";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { auditLog } from "~/integrations/tanstack-query/generated/domains/auditLog.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { AuditOrigin } from "./audit-log-entry";
import { foldAuditEntries } from "./audit-log-fold";
import {
  type AuditLogListOperations,
  type AuditLogSession,
  AuditLogList,
} from "./audit-log-list";
import { CubbyFieldActions } from "./cubby-field-actions";

const authenticatedSession = {
  isAuthenticated: true,
  isPending: false,
} satisfies AuditLogSession;

let activityError: Error | null = null;
let requestCount = 0;
let harness: ReturnType<typeof createBrowserTestHarness>;

const testOperations: AuditLogListOperations = {
  // The catalog remains responsible for input/output parsing and cache keys.
  // This is only the unavailable remote service represented in a browser test.
  list: auditLog.list.withTransport(async () => {
    requestCount += 1;
    if (activityError) throw activityError;
    return { entries: [] };
  }),
};

beforeEach(() => {
  activityError = new Error("Activity service unavailable");
  requestCount = 0;
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

function renderActivityLog() {
  return render(
    <AuditLogList operations={testOperations} session={authenticatedSession} />,
    { wrapper: harness.wrapper },
  );
}

describe("AuditLogList", () => {
  it("shows the workflow and separates nearby changes by source", () => {
    const base = {
      entryKey: "synthetic",
      entityKind: "product",
      entityId: "PRD-2CRC",
      canonicalEntityId: null,
      entityName: "Synthetic saw",
      displayImage: null,
      action: "update",
      changes: { name: { to: "Saw" } },
      references: {},
      userId: "user-1",
      channel: "api" as const,
      oauthClient: null,
      device: null,
      runId: null,
      createdAt: new Date(),
      user: null,
    };
    const { entries } = auditLogListOut.parse({
      entries: (
        [
          null,
          "capture",
          "capture",
          "pi_repair",
          "bank_booking",
          "repair_undo",
        ] as const
      ).map((writeSource, index) => ({
        ...base,
        writeSource,
        source: auditEventSource({
          ...base,
          writeSource,
        }),
        entryKey: String(index),
      })),
    });
    expect(foldAuditEntries(entries).map((group) => group.length)).toEqual([
      1, 2, 1, 1, 1,
    ]);
    render(
      <>
        {entries.map((entry) => (
          <AuditOrigin key={entry.entryKey} entry={entry} />
        ))}
      </>,
      { wrapper: harness.wrapper },
    );
    expect(screen.getAllByText("Cubby Capture")).toHaveLength(2);
    expect(screen.getByText("Pi automatic repair")).toBeVisible();
    expect(screen.getByText("Booked from bank charge")).toBeVisible();
    expect(screen.getByText("Repair undo")).toBeVisible();
    expect(screen.getByText("API")).toBeVisible();
  });

  it("separates different reported client names, folds null with missing, and shows the name once", () => {
    const at = new Date(Date.UTC(2026, 9, 11, 12, 0));
    const base = {
      entityKey: "synthetic",
      entityKind: "product",
      entityId: "PRD-2CRC",
      canonicalEntityId: null,
      entityName: "Synthetic saw",
      displayImage: null,
      action: "update",
      changes: { name: { to: "Saw" } },
      references: {},
      userId: "user-1",
      channel: "mcp" as const,
      oauthClient: null,
      device: null,
      runId: null,
      createdAt: at,
      user: null,
    };
    const { entries } = auditLogListOut.parse({
      entries: [
        { ...base, entryKey: "0", clientName: "Agent One" },
        { ...base, entryKey: "1", clientName: "Agent Two" },
        { ...base, entryKey: "2", clientName: null },
        { ...base, entryKey: "3" },
        {
          ...base,
          entryKey: "4",
          oauthClient: { id: "oauth-1", name: "Same Client" },
          clientName: "Same Client",
        },
        {
          ...base,
          entryKey: "5",
          oauthClient: { id: "oauth-2", name: "OAuth Client" },
          clientName: "Reported App",
        },
      ].map((entry) => ({ ...entry, source: auditEventSource(entry) })),
    });
    expect(foldAuditEntries(entries).map((group) => group.length)).toEqual([
      1, 1, 2, 1, 1,
    ]);
    render(
      <>
        {entries.slice(4).map((entry) => (
          <AuditOrigin key={entry.entryKey} entry={entry} />
        ))}
      </>,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByText("Same Client")).toBeVisible();
    expect(screen.getByText("Reported App")).toBeVisible();
    expect(screen.queryByText("OAuth Client", { exact: false })).toBeNull();
  });

  it("distinguishes a failed activity load and offers retry", async () => {
    renderActivityLog();

    expect(await screen.findByText("Couldn't load activity.")).toBeVisible();
    expect(screen.getByText("Activity service unavailable")).toBeVisible();
    expect(requestCount).toBe(1);

    activityError = null;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(requestCount).toBe(2));
    expect(await screen.findByText("No activity yet")).toBeVisible();
  });

  it("keeps an empty activity log distinct from a failed load", async () => {
    activityError = null;

    renderActivityLog();

    expect(await screen.findByText("No activity yet")).toBeVisible();
    expect(screen.queryByText("Couldn't load activity")).toBeNull();
  });

  it("folds a burst of edits and never repeats the record's own name", async () => {
    activityError = null;
    const at = (minute: number) =>
      new Date(Date.UTC(2026, 9, 11, 12, 0) - minute * 60_000);
    const edit = (key: string, minute: number, field: string) => ({
      entryKey: key,
      entityKind: "product" as const,
      entityId: "PRD-4K7M",
      canonicalEntityId: null,
      entityName: "Synthetic oat milk",
      displayImage: null,
      action: "update" as const,
      changes: { [field]: { from: "a", to: "b" } },
      references: {},
      userId: "user-a",
      channel: "web" as const,
      source: { icon: "web" as const, label: "Web" },
      oauthClient: null,
      device: null,
      runId: null,
      createdAt: at(minute),
      user: {
        id: "user-a",
        name: "Sam Example",
        email: "sam@example.com",
        image: null,
      },
    });
    const operations: AuditLogListOperations = {
      list: auditLog.list.withTransport(async () => ({
        entries: [
          edit("a", 0, "name"),
          edit("b", 2, "brand"),
          edit("c", 4, "name"),
        ],
      })),
    };
    render(
      <AuditLogList
        entityKind="product"
        entityId="PRD-4K7M"
        showEntityLink={false}
        operations={operations}
        session={authenticatedSession}
      />,
      { wrapper: harness.wrapper },
    );
    expect(await screen.findByText("3 updates · 2 fields")).toBeVisible();
    expect(screen.queryByText("Synthetic oat milk")).toBeNull();
  });

  it("names the records a relationship diff points at", async () => {
    activityError = null;
    const before = testShortcode("product", "audit-before");
    const after = testShortcode("product", "audit-after");
    const operations: AuditLogListOperations = {
      list: auditLog.list.withTransport(async () => ({
        entries: [
          {
            entryKey: "a",
            entityKind: "expense",
            entityId: testShortcode("expense", "audit-subject"),
            canonicalEntityId: null,
            entityName: "Synthetic groceries",
            displayImage: null,
            action: "update",
            changes: { productId: { from: before, to: after } },
            references: {
              [before]: { name: "Synthetic carrot", displayImage: null },
              [after]: { name: "Synthetic peeled carrot", displayImage: null },
            },
            userId: "user-a",
            channel: "web",
            source: { icon: "web", label: "Web" },
            oauthClient: null,
            device: null,
            runId: null,
            createdAt: new Date(Date.UTC(2026, 9, 11, 12, 0)),
            user: null,
          },
        ],
      })),
    };
    render(
      <AuditLogList operations={operations} session={authenticatedSession} />,
      { wrapper: harness.wrapper },
    );
    const link = await screen.findByRole("link", {
      name: new RegExp(`Synthetic peeled carrot\\s*${after}`, "u"),
    });
    expect(link.getAttribute("href")).toContain(after);
    expect(screen.getByText("Synthetic carrot")).toBeVisible();
  });

  it("uses declared field labels and keeps stored keys inside technical details", async () => {
    const operations: AuditLogListOperations = {
      list: auditLog.list.withTransport(async () => ({
        entries: [
          {
            entryKey: "a",
            entityKind: "product",
            entityId: testShortcode("product", "audit-label"),
            canonicalEntityId: null,
            entityName: "Synthetic oats",
            displayImage: null,
            action: "update",
            changes: {
              fdc_id: { from: 990001, to: 990002 },
              old_import_key: { to: "example" },
            },
            references: {},
            userId: "user-a",
            channel: "web",
            source: { icon: "web", label: "Web" },
            oauthClient: null,
            device: null,
            runId: null,
            createdAt: new Date(Date.UTC(2026, 9, 11, 12, 0)),
            user: null,
          },
        ],
      })),
    };
    render(
      <AuditLogList operations={operations} session={authenticatedSession} />,
      { wrapper: harness.wrapper },
    );
    expect(await screen.findByText("FDC ID")).toBeVisible();
    expect(screen.getByText("old import key")).toBeVisible();
    expect(screen.queryByText(/fdc_id/u)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Technical details" }));
    expect(screen.getByText("fdc_id, old_import_key")).toBeVisible();
  });

  it("supports controlled filter state and hides built-in chips when requested", async () => {
    const inputs: unknown[] = [];
    const operations: AuditLogListOperations = {
      list: auditLog.list.withTransport(async ({ input }) => {
        inputs.push(input);
        return { entries: [] };
      }),
    };
    render(
      <AuditLogList
        operations={operations}
        session={authenticatedSession}
        filter={{
          actions: new Set(["update"]),
          writers: new Set(["agents"]),
        }}
        hideFilterChips
      />,
      { wrapper: harness.wrapper },
    );
    expect(await screen.findByText("No changes match.")).toBeVisible();
    expect(screen.queryByRole("group", { name: "Action" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Writer" })).toBeNull();
    expect(inputs).toContainEqual(
      expect.objectContaining({
        action: ["update"],
        channel: ["mcp", "system"],
      }),
    );
  });

  it("folds consecutive Cubby writes to one collapsed row on a record timeline until expanded", async () => {
    const at = (minute: number) =>
      new Date(Date.UTC(2026, 9, 11, 12, 0) - minute * 60_000);
    const makeEntry = (key: string, minute: number, field: string) => {
      const base = {
        entryKey: key,
        entityKind: "product" as const,
        entityId: "PRD-4K7M",
        canonicalEntityId: null,
        entityName: "Synthetic oat milk",
        displayImage: null,
        action: "update" as const,
        changes: { [field]: { from: "a", to: "b" } },
        references: {},
        userId: "user-a",
        channel: "system" as const,
        writeSource: "pi_repair" as const,
        oauthClient: null,
        device: null,
        runId: null,
        createdAt: at(minute),
        user: null,
      };
      return { ...base, source: auditEventSource(base) };
    };
    const operations: AuditLogListOperations = {
      list: auditLog.list.withTransport(async () => ({
        entries: [
          makeEntry("cubby-1", 0, "name"),
          makeEntry("cubby-2", 60, "brandName"),
        ],
      })),
    };
    render(
      <AuditLogList
        record
        entityKind="product"
        entityId="PRD-4K7M"
        showEntityLink={false}
        operations={operations}
        session={authenticatedSession}
      />,
      { wrapper: harness.wrapper },
    );

    const summaryButton = await screen.findByRole("button", {
      name: "Cubby made 2 changes",
    });
    expect(summaryButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Pi automatic repair")).toBeNull();

    fireEvent.click(summaryButton);
    expect(summaryButton).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByText("Pi automatic repair")).toHaveLength(2);

    fireEvent.click(summaryButton);
    expect(summaryButton).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Pi automatic repair")).toBeNull();
  });

  it("keeps CubbyFieldActions mutation state and status isolated per field", async () => {
    const fillable = entityFieldModels.expense.fields.filter(
      (field) => field.control?.suggest?.mode === "fill",
    );
    expect(fillable.length).toBeGreaterThanOrEqual(2);
    const [firstField, secondField] = fillable;
    const appliedFields: string[] = [];
    const restore = overrideOperationDispatch(async (operation, input) => {
      if (operation !== "fieldAuthority.apply") {
        throw new Error(`Unexpected operation: ${operation}`);
      }
      appliedFields.push(String((input as { field?: unknown }).field));
      return { ok: true, data: { holder: "person" } };
    });

    try {
      const { entries } = auditLogListOut.parse({
        entries: [
          {
            entryKey: "multi-field-entry",
            entityKind: "expense",
            entityId: testShortcode("expense", "cubby-fields"),
            canonicalEntityId: null,
            entityName: "Synthetic expense",
            displayImage: null,
            action: "update",
            changes: {
              [firstField!.key]: { from: null, to: "value-one" },
              [secondField!.key]: { from: null, to: "value-two" },
            },
            references: {},
            userId: "user-a",
            channel: "system",
            source: { icon: "automation", label: "System" },
            oauthClient: null,
            device: null,
            runId: null,
            provenance: {
              rule: "supported-field-fill",
              scope: { kind: "fields", key: "expense" },
              version: 1,
              inputs: [],
            },
            createdAt: new Date(Date.UTC(2026, 9, 11, 12, 0)),
            user: null,
          },
        ],
      });

      render(<CubbyFieldActions entry={entries[0]!} />, {
        wrapper: harness.wrapper,
      });

      const firstRow = screen.getByText(firstField!.label).closest("div")!;
      const secondRow = screen.getByText(secondField!.label).closest("div")!;

      fireEvent.click(
        within(firstRow).getByRole("button", {
          name: `Keep ${firstField!.label}`,
        }),
      );

      expect(
        await within(firstRow).findByText(`${firstField!.label}: Value kept.`),
      ).toBeVisible();
      expect(
        within(firstRow).getByRole("button", {
          name: `Keep ${firstField!.label}`,
        }),
      ).toBeDisabled();
      expect(
        within(firstRow).getByRole("button", {
          name: `Undo ${firstField!.label}`,
        }),
      ).toBeDisabled();
      expect(
        within(secondRow).getByRole("button", {
          name: `Keep ${secondField!.label}`,
        }),
      ).toBeEnabled();
      expect(
        within(secondRow).getByRole("button", {
          name: `Undo ${secondField!.label}`,
        }),
      ).toBeEnabled();

      fireEvent.click(
        within(secondRow).getByRole("button", {
          name: `Undo ${secondField!.label}`,
        }),
      );
      expect(
        await within(secondRow).findByText(
          `${secondField!.label}: Change undone.`,
        ),
      ).toBeVisible();
      expect(appliedFields).toEqual([firstField!.key, secondField!.key]);
    } finally {
      restore();
    }
  });
});
