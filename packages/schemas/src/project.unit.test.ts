import {
  projectCreateInput,
  projectUpdateData,
} from "@cubby/schemas/entities/project";
import { describe, expect, it } from "vitest";
import {
  describeAttentionItem,
  expenseAnalyzeInput,
  projectDashboardSummaryOut,
  projectPortfolioAnalyticsOut,
  type ProjectAttentionDescribable,
} from "./project";

// Native's JSON adapter formats these server-owned figures. Keep its field paths pinned here
// so a server rename cannot ship successfully while the installed adapter expects the old key.
describe("native project analytics contract", () => {
  it("keeps required summary figures and unknown estimates readable by the native adapter", () => {
    const figures = projectDashboardSummaryOut.shape.summary.pick({
      activeProjectCount: true,
      openTaskCount: true,
      actualSpend: true,
    });
    expect(
      figures.parse({
        activeProjectCount: 2,
        openTaskCount: 3,
        actualSpend: 125,
      }),
    ).toEqual({
      activeProjectCount: 2,
      openTaskCount: 3,
      actualSpend: 125,
    });
    const row = projectPortfolioAnalyticsOut.shape.costVsEstimate.element.pick({
      projectId: true,
      projectName: true,
      actual: true,
      committed: true,
      estimate: true,
    });
    const known = {
      projectId: "PRJ-2345",
      projectName: "Fixture renovation",
      actual: 125,
      committed: 25,
    };
    expect(row.parse({ ...known, estimate: null }).estimate).toBeNull();
    expect(row.safeParse(known).success).toBe(false);
  });
});

describe("expense analyzer input", () => {
  it("rejects the same dimension on both axes", () => {
    expect(
      expenseAnalyzeInput.safeParse({
        filters: {},
        rowDimension: "trade",
        columnDimension: "trade",
        comparison: "none",
      }).success,
    ).toBe(false);
  });

  it("requires an explicit bounded range for previous-period comparison", () => {
    expect(
      expenseAnalyzeInput.safeParse({
        filters: { dateFrom: "2026-06-01" },
        rowDimension: "project",
        comparison: "previousPeriod",
      }).success,
    ).toBe(false);
    expect(
      expenseAnalyzeInput.safeParse({
        filters: { dateFrom: "2026-06-01", dateTo: "2026-06-15" },
        rowDimension: "project",
        comparison: "previousPeriod",
      }).success,
    ).toBe(true);
  });

  it("rejects previous-period comparison when Month is either axis", () => {
    const filters = { dateFrom: "2026-06-01", dateTo: "2026-06-15" };
    expect(
      expenseAnalyzeInput.safeParse({
        filters,
        rowDimension: "month",
        comparison: "previousPeriod",
      }).success,
    ).toBe(false);
    expect(
      expenseAnalyzeInput.safeParse({
        filters,
        rowDimension: "project",
        columnDimension: "month",
        comparison: "previousPeriod",
      }).success,
    ).toBe(false);
  });
});

describe("project resource URLs", () => {
  it("accepts and preserves complete Google Drive folder URLs", () => {
    const standard =
      "https://drive.google.com/drive/folders/abc123?usp=sharing#details";
    const accountPrefixed =
      "https://drive.google.com/drive/u/2/folders/def456?resourcekey=key";

    expect(
      projectCreateInput.parse({
        name: "Drive links",
        googleDriveFolderUrl: standard,
      }).googleDriveFolderUrl,
    ).toBe(standard);
    expect(
      projectUpdateData.parse({
        googleDriveFolderUrl: accountPrefixed,
      }).googleDriveFolderUrl,
    ).toBe(accountPrefixed);
  });

  it("accepts and preserves supported Notion page URLs", () => {
    const urls = [
      "https://notion.so/Project-0123456789abcdef",
      "https://www.notion.so/workspace/Project-0123456789abcdef?pvs=4",
      "https://cubby.notion.site/Project-0123456789abcdef#section",
      "https://docs.team.notion.site/Project-0123456789abcdef",
      "https://app.notion.com/p/nickysemenza/d4ffaba2e4b240ebb4aa8b7d80a7aabb",
      "https://app.notion.com/p/nickysemenza/Backyard-Project-Main-Page-d4ffaba2e4b240ebb4aa8b7d80a7aabb?source=copy_link",
    ];

    for (const notionPageUrl of urls) {
      expect(projectUpdateData.parse({ notionPageUrl }).notionPageUrl).toBe(
        notionPageUrl,
      );
    }
  });

  it("rejects invalid, insecure, and mismatched-provider URLs", () => {
    const invalidDriveUrls = [
      "not a URL",
      "http://drive.google.com/drive/folders/abc123",
      "https://drive.google.com/drive/my-drive",
      "https://notion.so/Project-0123456789abcdef",
    ];
    const invalidNotionUrls = [
      "not a URL",
      "http://notion.so/Project-0123456789abcdef",
      "https://notion.so/",
      "https://notion.so.evil.example/Project-0123456789abcdef",
      "https://notion.com/Project-0123456789abcdef",
      "https://evil.notion.com/Project-0123456789abcdef",
      "https://drive.google.com/drive/folders/abc123",
    ];

    for (const googleDriveFolderUrl of invalidDriveUrls) {
      expect(
        projectUpdateData.safeParse({ googleDriveFolderUrl }).success,
      ).toBe(false);
    }
    for (const notionPageUrl of invalidNotionUrls) {
      expect(projectUpdateData.safeParse({ notionPageUrl }).success).toBe(
        false,
      );
    }
  });

  it("normalizes empty input to null and exposes both fields in ProjectOut", () => {
    expect(
      projectCreateInput.parse({
        name: "Clear links",
        googleDriveFolderUrl: "",
        notionPageUrl: "   ",
      }),
    ).toMatchObject({
      googleDriveFolderUrl: null,
      notionPageUrl: null,
    });
    expect(
      projectUpdateData.parse({
        googleDriveFolderUrl: " ",
        notionPageUrl: "",
      }),
    ).toEqual({
      googleDriveFolderUrl: null,
      notionPageUrl: null,
    });
  });
});

describe("describeAttentionItem", () => {
  const cases: Array<[string, ProjectAttentionDescribable]> = [
    [
      "overdue_task",
      {
        name: "Order countertop",
        type: "overdue_task",
        facts: { due: "2026-06-04", daysOverdue: 78 },
      },
    ],
    [
      "stalled_project",
      {
        name: "Garage floor",
        type: "stalled_project",
        facts: {
          lastActivity: "2022-06-04",
          daysSinceActivity: 1174,
          thresholdDays: 30,
        },
      },
    ],
    [
      "missing_budget",
      {
        name: "Backyard fence",
        type: "missing_budget",
        facts: { spend: 36291.4, actualSpend: 34120, committedSpend: 2171.4 },
      },
    ],
    [
      "past_due_planned_expense",
      {
        name: "Quartz deposit",
        type: "past_due_planned_expense",
        facts: { plannedFor: "2026-06-04", daysPastDue: 78, cost: 2400 },
      },
    ],
    [
      "unclassified_expense",
      {
        name: "Hardware store run",
        type: "unclassified_expense",
        facts: { date: null },
      },
    ],
    [
      "blocked_work singular",
      {
        name: "Kitchen remodel",
        type: "blocked_work",
        facts: { blockedTasks: 1 },
      },
    ],
    [
      "blocked_work plural",
      {
        name: "Kitchen remodel",
        type: "blocked_work",
        facts: { blockedTasks: 3 },
      },
    ],
    [
      "date_window_drift start",
      {
        name: "Kitchen remodel",
        type: "date_window_drift",
        facts: {
          side: "start",
          override: "2022-06-05",
          derived: "2022-06-04",
          daysHidden: 1,
        },
      },
    ],
    [
      "date_window_drift end",
      {
        name: "Kitchen remodel",
        type: "date_window_drift",
        facts: {
          side: "end",
          override: "2022-06-05",
          derived: "2022-06-20",
          daysHidden: 15,
        },
      },
    ],
  ];

  it("names its entity in every rule's sentence", () => {
    for (const [label, item] of cases) {
      // oxlint-disable-next-line vitest/valid-expect -- The second argument is an assertion label for this table-driven check.
      expect(describeAttentionItem(item), label).toContain(`"${item.name}"`);
    }
  });
});
