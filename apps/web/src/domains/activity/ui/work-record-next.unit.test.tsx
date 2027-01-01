import { testShortcode } from "@cubby/schemas/testing";
import { workLedgerRow, type WorkLedgerRow } from "@cubby/schemas/work-ledger";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import {
  buildSyntheticBackgroundOverview,
  SYNTH_PARTY_A,
} from "~/domains/system/ui/background/background-overview.fixtures";

import type { LiveWork } from "./work-ledger-model";
import { WorkRecordNext } from "./work-record-next";

const purchaseId = testShortcode("purchase", "work-record-next");
const nextAt = "2026-11-16T15:00:00.000Z";
const itemization = workLedgerRow.parse({
  key: "order-items",
  check: "purchase_itemization",
  entity: "purchase",
  id: purchaseId,
  name: "Synthetic order",
  family: "research",
  executor: "human",
  reason: "Review the retained order or add an itemized receipt.",
  reasonKeys: ["purchase-missing-items"],
  owners: [],
  shared: true,
  gaps: [],
  dataQuality: null,
  amount: null,
  date: null,
  link: { kind: "record" },
  actions: [],
  displayImages: [],
  priority: null,
  rankReason: "Recent purchase",
  resource: "Order evidence",
  scoreAfter: null,
});

function recordWork(id: string): LiveWork {
  return {
    id,
    kind: "run",
    workClass: "immediate",
    state: "waiting",
    actor: null,
    label: "Check order history",
    reason: "Waiting for sign-in to be renewed",
    record: { entity: "purchase", id },
    run: null,
    eligibleAt: nextAt,
    canRunNow: false,
  };
}

it("shows required itemization and the source's actual selection rule without an ETA", () => {
  render(
    <WorkRecordNext
      row={itemization}
      reason={itemization.reason}
      live={[]}
      observation={buildSyntheticBackgroundOverview()}
    />,
  );
  expect(screen.getByText("Item details required")).toBeInTheDocument();
  expect(screen.getByText(/add an itemized receipt/)).toBeInTheDocument();
  expect(screen.getByText(/When Chrome is idle/)).toBeInTheDocument();
  expect(screen.queryByText(/Source forecast/)).toBeNull();
});

it("keeps a manual expectation decision separate from automatic itemization", () => {
  const row = { ...itemization, check: "purchase_itemization_expectation" };
  render(
    <WorkRecordNext
      row={row}
      reason="Classify the itemization expectation."
      live={[]}
      observation={buildSyntheticBackgroundOverview()}
    />,
  );
  expect(
    screen.getByText("Decide whether this purchase needs item details"),
  ).toBeInTheDocument();
  expect(screen.queryByText("Itemize purchases")).toBeNull();
});

it("uses an exact admitted record and eligibility before the shared rule", () => {
  render(
    <WorkRecordNext
      row={itemization}
      reason={itemization.reason}
      live={[
        {
          ...recordWork(testShortcode("purchase", "other-work-record")),
          state: "active",
          reason: "Working on another order",
        },
        recordWork(purchaseId),
      ]}
      observation={buildSyntheticBackgroundOverview()}
    />,
  );
  expect(
    screen.getByText(/Admitted work.*Waiting for sign-in/),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Working on another order/)).toBeNull();
  expect(screen.queryByText(/When Chrome is idle/)).toBeNull();
  expect(document.querySelector("time")).toHaveAttribute("datetime", nextAt);
});

it("shows carrier-specific evidence and a task's actual deadline", () => {
  const parcel: WorkLedgerRow = {
    ...itemization,
    entity: "shipment",
    check: "carrier_tracking",
    executor: "external",
  };
  const { rerender } = render(
    <WorkRecordNext
      row={parcel}
      reason="Earliest next Chrome check tomorrow. An allowed browser must be online."
      live={[]}
      observation={buildSyntheticBackgroundOverview()}
    />,
  );
  expect(
    screen.getByText(/An allowed browser must be online/),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Source forecast/)).toBeNull();

  rerender(
    <WorkRecordNext
      row={{
        ...parcel,
        check: "task-overdue",
        executor: "human",
        date: "2026-11-15",
      }}
      reason="Review the missed date and complete, reschedule or unblock the task."
      live={[]}
    />,
  );
  expect(screen.getByText("Member action")).toBeInTheDocument();
  expect(document.querySelector("time")).toHaveAttribute(
    "datetime",
    "2026-11-15",
  );
});

it("shows that old mail search is off and leaves an exact email on its own classifier lane", () => {
  const observation = buildSyntheticBackgroundOverview();
  const { rerender } = render(
    <WorkRecordNext
      row={{ ...itemization, check: "purchase_primary_evidence" }}
      reason="Find source evidence for this order."
      live={[]}
      observation={observation}
    />,
  );
  expect(screen.getByText(/Turned off by member/)).toBeInTheDocument();
  expect(screen.getByText(/Until turned on by a member/)).toBeInTheDocument();
  expect(screen.queryByText(/Source forecast/)).toBeNull();

  rerender(
    <WorkRecordNext
      row={{
        ...itemization,
        entity: "email",
        id: testShortcode("email", "classifier-work-record"),
        check: "email_relevance_undecided",
        executor: "automatic",
        owners: [{ id: SYNTH_PARTY_A, name: "Alex" }],
      }}
      reason="The saved email needs a relevance decision."
      live={[
        {
          ...recordWork("provider-ai"),
          kind: "pass",
          producer: "provider:ai",
          record: null,
          reason: "Waiting for AI funding",
        },
      ]}
      observation={observation}
    />,
  );
  expect(screen.getByText(/Saved mail/)).toBeInTheDocument();
  expect(screen.getByText(/Waiting for AI funding/)).toBeInTheDocument();
  expect(screen.queryByText(/Turned off by member/)).toBeNull();
});

it("uses a last observed run with a stale source snapshot and withholds the forecast", () => {
  const observation = buildSyntheticBackgroundOverview();
  observation.meta.stale = true;
  const { rerender } = render(
    <WorkRecordNext
      row={{
        ...itemization,
        entity: "email",
        check: "email_not_imported",
        executor: "automatic",
      }}
      reason="The order email is saved and still needs import."
      live={[]}
      observation={observation}
    />,
  );
  expect(screen.getByText(/Last saved observation/)).toBeInTheDocument();
  expect(
    screen.getByText(/Last observed source run.*Sample Seeds/),
  ).toBeInTheDocument();
  expect(screen.queryByText(/Source forecast/)).toBeNull();

  rerender(
    <WorkRecordNext
      row={{
        ...itemization,
        entity: "product",
        check: "product_image",
        executor: "agent",
      }}
      reason="Find a photo of the exact variant."
      live={[]}
      observation={buildSyntheticBackgroundOverview()}
    />,
  );
  expect(screen.getByText(/Store redirected Chrome/)).toBeInTheDocument();
  expect(screen.getByText(/Cover lookup forecast/)).toBeInTheDocument();
});
