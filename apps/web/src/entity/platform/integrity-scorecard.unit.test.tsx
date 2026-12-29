import type { RepairReferentialLivenessOut } from "@cubby/schemas/maintenance";
import type { ProblemsCount } from "@cubby/schemas/problems";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { problems } from "~/integrations/tanstack-query/generated/domains/problems.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { IntegrityScorecard } from "./integrity-scorecard";

const ZERO_BY_TYPE: ProblemsCount["byType"] = {
  duplicateProductIdentities: 0,
  orphanedProducts: 0,
  unconnectedEntities: 0,
  toolsUsedOutsideOwnership: 0,
  weightSoldProducts: 0,
  duplicateVendors: 0,
  productIdentifiersOutsideIssuer: 0,
  productsWithInvalidBarcodes: 0,
  invalidFinancialJson: 0,
  referentialLivenessViolations: 0,
  dependencyCycles: 0,
  incompleteTransactionImports: 0,
  duplicateSettledMoney: 0,
  duplicateIssuerOrderIds: 0,
  unsettledOrdersWithBankDuplicates: 0,
  shipmentFulfillmentAnomalies: 0,
  cancellationConservationViolations: 0,
  conflictingOrderLineDecisions: 0,
  unappliedOrderCancellation: 0,
  cookbookSourceCoverageGaps: 0,
  ingredientsWithPartialCoverage: 0,
  productsWithIslandedMappings: 0,
  productsWithTitleDerivableSize: 0,
  productsWithBetterUpcData: 0,
};

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
let reportAnswer: ProblemsCount;
let repairCalls: Array<{ dryRun: boolean }>;
let repairAnswer: RepairReferentialLivenessOut;

beforeEach(() => {
  harness = createBrowserTestHarness();
  repairCalls = [];
  reportAnswer = {
    total: 0,
    coverageTotal: 0,
    byType: { ...ZERO_BY_TYPE },
  };
  repairAnswer = {
    dryRun: true,
    scanned: 2,
    repairable: 2,
    repairedParents: 0,
    resolvedViolations: 0,
    manualRequired: 0,
    remaining: 2,
    remainingRepairable: 2,
    byEntity: [],
  };
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "problems.report") {
      return { ok: true, data: reportAnswer };
    }
    if (operation === "maintenance.repairReferentialLiveness") {
      const payload = input as { dryRun: boolean };
      repairCalls.push(payload);
      return {
        ok: true,
        data: payload.dryRun
          ? repairAnswer
          : {
              ...repairAnswer,
              dryRun: false,
              repairedParents: 1,
              resolvedViolations: 3,
              remaining: 0,
              remainingRepairable: 0,
            },
      };
    }
    throw new Error(`unexpected ${operation}`);
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
});

const renderScorecard = (
  props: {
    onInspectReferentialLiveness?: () => void;
    onRepaired?: () => void;
  } = {},
) =>
  render(
    <IntegrityScorecard
      operations={{
        problemsReport: problems.report,
        repairReferentialLiveness: maintenance.repairReferentialLiveness,
      }}
      onInspectReferentialLiveness={props.onInspectReferentialLiveness}
      onRepaired={props.onRepaired ?? vi.fn()}
    />,
    { wrapper: harness.wrapper },
  );

describe("IntegrityScorecard", () => {
  it("groups hard invariants, hygiene defects, and coverage backlogs with healthy and non-zero states", async () => {
    reportAnswer = {
      total: 11,
      coverageTotal: 4,
      byType: {
        ...ZERO_BY_TYPE,
        duplicateSettledMoney: 2,
        conflictingOrderLineDecisions: 1,
        duplicateVendors: 5,
        orphanedProducts: 3,
        weightSoldProducts: 4,
      },
    };
    renderScorecard();

    const invariantsTable = await screen.findByRole("table", {
      name: "Hard integrity invariants",
    });
    const settledRow = within(invariantsTable)
      .getByText("Duplicate settled money")
      .closest("tr") as HTMLElement;
    expect(within(settledRow).getByText("Violation")).toBeVisible();
    expect(within(settledRow).getByText("2")).toBeVisible();
    expect(
      within(settledRow).getByRole("link", { name: "Finance triage" }),
    ).toHaveAttribute("href", "/finance/triage");

    const orderConflict = within(invariantsTable)
      .getByText("Conflicting order line decisions")
      .closest("tr") as HTMLElement;
    expect(
      within(orderConflict).getByRole("link", { name: "Review in Work" }),
    ).toHaveAttribute("href", "/work");
    const livenessRow = within(invariantsTable)
      .getByText("Referential liveness")
      .closest("tr") as HTMLElement;
    expect(within(livenessRow).getByText("Healthy")).toBeVisible();
    expect(within(livenessRow).getByText("0")).toBeVisible();

    const hygieneTable = screen.getByRole("table", {
      name: "Data quality and hygiene",
    });
    const vendorRow = within(hygieneTable)
      .getByText("Duplicate vendors")
      .closest("tr") as HTMLElement;
    expect(within(vendorRow).getByText("Needs review")).toBeVisible();
    expect(within(vendorRow).getByText("5")).toBeVisible();
    expect(
      within(vendorRow).getByRole("link", { name: "Review in Work" }),
    ).toHaveAttribute("href", "/work");

    const coverageTable = screen.getByRole("table", {
      name: "Coverage backlogs",
    });
    const upcRow = within(coverageTable)
      .getByText("Cached UPC proposals")
      .closest("tr") as HTMLElement;
    expect(within(upcRow).getByText("Not counted")).toBeVisible();
  });

  it("filters to non-zero checks and surfaces timed-out detectors", async () => {
    reportAnswer = {
      total: 3,
      coverageTotal: 0,
      byType: {
        ...ZERO_BY_TYPE,
        orphanedProducts: 3,
      },
      incompleteTypes: ["dependencyCycles"],
    };
    renderScorecard();

    expect(
      await screen.findByText(/Some detectors timed out during this scan/),
    ).toBeVisible();

    const filterButton = screen.getByRole("button", { name: "Non-zero only" });
    fireEvent.click(filterButton);

    const invariantsTable = screen.getByRole("table", {
      name: "Hard integrity invariants",
    });
    expect(
      within(invariantsTable).getByText("Dependency cycles"),
    ).toBeVisible();
    expect(within(invariantsTable).getByText("Timed out")).toBeVisible();
    expect(
      within(invariantsTable).queryByText("Duplicate settled money"),
    ).toBeNull();
  });

  it("previews and applies referential liveness repairs when violations exist", async () => {
    reportAnswer = {
      total: 2,
      coverageTotal: 0,
      byType: {
        ...ZERO_BY_TYPE,
        referentialLivenessViolations: 2,
      },
    };
    const onInspect = vi.fn();
    const onRepaired = vi.fn();
    renderScorecard({
      onInspectReferentialLiveness: onInspect,
      onRepaired,
    });

    const inspectBtn = await screen.findByRole("button", {
      name: "Inspect graph",
    });
    fireEvent.click(inspectBtn);
    expect(onInspect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Preview repair" }));
    expect(
      await screen.findByText("Preview found 2 repairable · 0 manual"),
    ).toBeVisible();
    expect(repairCalls).toEqual([{ dryRun: true }]);

    reportAnswer = {
      total: 0,
      coverageTotal: 0,
      byType: { ...ZERO_BY_TYPE },
    };
    fireEvent.click(
      screen.getByRole("button", { name: "Repair current backlog" }),
    );
    expect(await screen.findByText("Repaired 3")).toBeVisible();
    expect(repairCalls).toEqual([{ dryRun: true }, { dryRun: false }]);
    expect(onRepaired).toHaveBeenCalled();
  });
});
