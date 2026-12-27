import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  ReceiptInvestigationDetailActions,
  receiptInvestigationActions,
} from "./receipt-investigation";

vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());

const { navigate, start, relation, wake } = vi.hoisted(() => ({
  navigate: vi.fn(),
  start: vi.fn(),
  relation: vi.fn(),
  wake: vi.fn(),
}));

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- observe the Run navigation without opening a live route.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => navigate,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- synthetic transport, no Runs are launched by this test.
vi.mock("~/integrations/tanstack-query/generated/domains/run.gen", () => ({
  run: { startInvestigation: { call: start } },
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- product purchase pages are synthetic.
vi.mock(
  "~/integrations/tanstack-query/generated/domains/entityGraph.gen",
  () => ({
    entityGraph: { relation: { call: relation } },
  }),
);
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- no extension is required for receipt investigation.
vi.mock("./chrome-bridge", () => ({
  wakeChromeAgentCommands: wake,
}));

beforeEach(() => {
  navigate.mockReset().mockResolvedValue(undefined);
  relation.mockReset();
  start.mockReset().mockResolvedValue({ runId: "RUN-TEST2", created: true });
  wake.mockReset();
});

it.each([
  ["purchase", "PUR-TEST2"],
  ["shopOrder", "SHO-TEST2"],
  ["financialTransaction", "FTX-TEST2"],
  ["expense", "EXP-TEST2"],
] as const)("starts receipt repair in one click on %s", async (entity, id) => {
  render(<ReceiptInvestigationDetailActions entity={entity} record={{ id }} />);
  fireEvent.click(screen.getByRole("button", { name: "Find receipt" }));
  expect(start).toHaveBeenCalledExactlyOnceWith({
    target: { entity, id },
    intent: "find_receipt",
    mode: "repair",
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith({ to: "/runs/RUN-TEST2" }),
  );
});

it.each([
  [null, "Find purchase", "find_purchase", "repair"],
  ["PUR-TEST2", "Find receipt", "find_receipt", "repair"],
  [null, "Investigate only", "find_purchase", "investigate"],
] as const)(
  "starts shipment work with purchase %s and action %s",
  async (purchaseId, name, intent, mode) => {
    const record = { id: "SHIP-TEST2", purchaseId };
    render(
      <ReceiptInvestigationDetailActions entity="shipment" record={record} />,
    );
    fireEvent.click(screen.getByRole("button", { name }));
    expect(start).toHaveBeenCalledExactlyOnceWith({
      target: { entity: "shipment", id: record.id },
      intent,
      mode,
    });
    await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  },
);

it("registers actions for the shipment row and inspector and requests its link", () => {
  const actions = receiptInvestigationActions("shipment");
  expect(actions.map(({ verb }) => verb)).toEqual([
    "findReceipt",
    "findPurchase",
    "investigateOnly",
  ]);
  for (const action of actions) {
    expect(action.surfaces).toEqual(["row", "inspector"]);
    expect(action.readFields).toContain("purchaseId");
  }
});

const product = { id: "PRD-TEST2" };
const first = { purchaseId: "PUR-TEST2", displayLabel: "First order" };
const second = { purchaseId: "PUR-TEST3", displayLabel: "Second order" };

it("does not start a Run without a linked purchase", async () => {
  relation.mockResolvedValue({ items: [], totalCount: 0 });
  render(
    <ReceiptInvestigationDetailActions entity="product" record={product} />,
  );
  const button = screen.getByRole("button", { name: "Find receipt" });
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeEnabled());
  expect(relation).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it("uses the sole linked purchase without prompting", async () => {
  relation.mockResolvedValue({ items: [first], totalCount: 1 });
  render(
    <ReceiptInvestigationDetailActions entity="product" record={product} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Find receipt" }));
  await waitFor(() =>
    expect(start).toHaveBeenCalledExactlyOnceWith({
      target: {
        entity: "product",
        id: product.id,
        purchaseId: first.purchaseId,
      },
      intent: "find_receipt",
      mode: "repair",
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("waits for a choice when the product has multiple purchases", async () => {
  relation.mockResolvedValue({ items: [first, second], totalCount: 2 });
  render(
    <ReceiptInvestigationDetailActions entity="product" record={product} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Investigate only" }));
  await screen.findByRole("dialog", { name: "Choose a purchase" });
  expect(start).not.toHaveBeenCalled();
  const picker = screen.getByRole("combobox", { name: "Purchase" });
  fireEvent.focus(picker);
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "Second order" }));
  await waitFor(() =>
    expect(start).toHaveBeenCalledExactlyOnceWith({
      target: {
        entity: "product",
        id: product.id,
        purchaseId: second.purchaseId,
      },
      intent: "find_receipt",
      mode: "investigate",
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
