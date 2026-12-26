import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ClusterRecords } from "./needs-you";
import { useNeedsYouClusterDecision } from "./needs-you-triage";

const NOW = "2026-12-01T12:00:00.000Z";
const CLUSTER_KEY = "finance:fac-test:synthetic-transfer:outflow";
const CROCKFORD = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

const makeId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function makeCode(prefix: string, index: number) {
  const base = CROCKFORD.length;
  const hi = CROCKFORD[Math.floor(index / base) % base]!;
  const lo = CROCKFORD[index % base]!;
  return `${prefix}-AA${hi}${lo}`;
}

function makeQuestion(index: number): NeedsYouQuestionWire {
  return {
    id: makeId(index),
    kind: "triage_decision",
    clusterKey: CLUSTER_KEY,
    clusterCount: 51,
    prompt: `Classify synthetic row ${index}?`,
    createdAt: NOW,
    urgency: "missing_fact",
    primaryRef: {
      entity: "sourceTransactionRecord",
      id: makeCode("STR", index),
      label: `Synthetic row ${index}`,
    },
    secondaryRef: null,
    aiSuggestion: {
      actionId: "classify:account_transfer",
      confidence: 0.94,
      rationale: "Moves funds between household accounts.",
      proposedRule: {
        label: "Synthetic transfer rule",
        match: {
          domain: "finance",
          direction: "outflow",
          field: "descriptor",
          patternKind: "contains",
          pattern: "synthetic transfer",
        },
        outcome: { domain: "finance", kind: "account_transfer" },
      },
    },
    actions: [
      {
        id: "classify:purchase",
        kind: "classify_kind",
        label: "Purchase",
        standing: false,
      },
      {
        id: "classify:account_transfer",
        kind: "classify_kind",
        label: "Transfer",
        standing: false,
      },
    ],
  };
}

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  harness?.dispose();
});

async function chooseAction(label: string) {
  const trigger = screen.getByRole("combobox", {
    name: "Answer for selected records",
  });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const option = await screen.findByRole("option", { name: label });
  fireEvent.pointerMove(option);
  fireEvent.pointerDown(option);
  fireEvent.click(option);
  await waitFor(() => {
    expect(trigger).toHaveTextContent(label);
  });
}

describe("ClusterRecords", () => {
  it("scopes group detail and decideCluster to finance and only submits the 50 visible rows when row 51 is off-page", async () => {
    const allItems = Array.from({ length: 51 }, (_, i) => makeQuestion(i + 1));
    const reads: OperationWireValue[] = [];
    const writes: OperationWireValue[] = [];
    let answered = false;

    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "machinery.needsYou") {
        reads.push(input);
        const { offset = 0, limit = 50 } = input as {
          offset?: number;
          limit?: number;
        };
        const remaining = answered ? allItems.slice(50) : allItems;
        const page = remaining.slice(offset, offset + limit);
        return {
          ok: true,
          data: {
            totalCount: remaining.length,
            alertCount: 0,
            missingFactCount: remaining.length,
            clusterCount: remaining.length > 0 ? 1 : 0,
            items: page,
            groups: page[0]
              ? [
                  {
                    clusterKey: CLUSTER_KEY,
                    kind: "triage_decision",
                    urgency: "missing_fact",
                    count: remaining.length,
                    sample: page[0],
                  },
                ]
              : [],
          },
        };
      }
      if (operation === "machinery.decideCluster") {
        writes.push(input);
        answered = true;
        return {
          ok: true,
          data: {
            applied: 50,
            skipped: 0,
            remaining: 1,
            ruleShortcode: null,
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<ClusterRecords cluster={CLUSTER_KEY} domain="finance" />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Classify synthetic row 1?")).toBeVisible();
    expect(reads[0]).toEqual({
      clusterKey: CLUSTER_KEY,
      limit: 50,
      offset: 0,
      domain: "finance",
    });

    // No whole-cluster escape hatch and no submit control for an empty selection.
    expect(screen.queryByLabelText(/Apply to entire group/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Apply to/i })).toBeNull();

    // Selecting all on page includes only the 50 visible rows, never row 51.
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select all on page" }),
    );
    expect(
      screen.getByText("50 of 50 selected on this page · 51 in group"),
    ).toBeVisible();

    const submit = screen.getByRole("button", {
      name: "Apply to 50 selected questions",
    });
    expect(submit).toBeDisabled();

    await chooseAction("Transfer");
    // Standing rule stays an explicit opt-in choice.
    const saveRule = screen.getByRole("checkbox", {
      name: "Save as standing rule",
    });
    expect(saveRule).toHaveAttribute("aria-checked", "false");
    expect(submit).toBeEnabled();

    fireEvent.click(submit);

    await waitFor(() => {
      expect(writes).toHaveLength(1);
    });
    const payload = writes[0] as {
      clusterKey: string;
      actionId: string;
      questionIds: string[];
      domain?: string;
      saveAsStandingRule?: boolean;
    };
    expect(payload).toEqual({
      clusterKey: CLUSTER_KEY,
      actionId: "classify:account_transfer",
      questionIds: allItems.slice(0, 50).map((item) => item.id),
      domain: "finance",
    });
    expect(payload.questionIds).not.toContain(allItems[50]!.id);
    expect(payload.saveAsStandingRule).toBeUndefined();

    // After refetch, row 51 remains untouched and no group Undo control exists.
    expect(await screen.findByText("Classify synthetic row 51?")).toBeVisible();
    expect(screen.getByText("Answered 50 questions · 1 left")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Undo/i })).toBeNull();
  });

  it("excludes unselected rows, states exact selected count, and saves a standing rule only when explicitly checked", async () => {
    const items = [makeQuestion(1), makeQuestion(2), makeQuestion(3)];
    const writes: OperationWireValue[] = [];

    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "machinery.needsYou") {
        return {
          ok: true,
          data: {
            totalCount: items.length,
            alertCount: 0,
            missingFactCount: items.length,
            clusterCount: 1,
            items,
            groups: [
              {
                clusterKey: CLUSTER_KEY,
                kind: "triage_decision",
                urgency: "missing_fact",
                count: items.length,
                sample: items[0]!,
              },
            ],
          },
        };
      }
      if (operation === "machinery.decideCluster") {
        writes.push(input);
        return {
          ok: true,
          data: {
            applied: 2,
            skipped: 0,
            remaining: 1,
            ruleShortcode: "RUL-AA22",
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<ClusterRecords cluster={CLUSTER_KEY} />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Classify synthetic row 1?")).toBeVisible();
    fireEvent.click(screen.getByLabelText(`Select ${makeCode("STR", 1)}`));
    fireEvent.click(screen.getByLabelText(`Select ${makeCode("STR", 3)}`));

    await chooseAction("Transfer");
    const saveRuleCheckbox = screen.getByRole("checkbox", {
      name: "Save as standing rule",
    });
    fireEvent.click(saveRuleCheckbox);
    expect(saveRuleCheckbox).toHaveAttribute("aria-checked", "true");

    // Changing the selection resets the standing-rule toggle back off.
    fireEvent.click(screen.getByLabelText(`Select ${makeCode("STR", 2)}`));
    expect(saveRuleCheckbox).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByLabelText(`Select ${makeCode("STR", 2)}`));
    expect(saveRuleCheckbox).toHaveAttribute("aria-checked", "false");

    // Opt back in explicitly for the two selected rows.
    fireEvent.click(saveRuleCheckbox);
    fireEvent.change(screen.getByLabelText("Rule name"), {
      target: { value: "My explicit rule" },
    });

    const submit = screen.getByRole("button", {
      name: "Apply to 2 selected questions",
    });
    fireEvent.click(submit);

    await waitFor(() => {
      expect(writes).toHaveLength(1);
    });
    expect(writes[0]).toEqual({
      clusterKey: CLUSTER_KEY,
      actionId: "classify:account_transfer",
      questionIds: [makeId(1), makeId(3)],
      saveAsStandingRule: true,
      ruleLabel: "My explicit rule",
    });
    expect(
      await screen.findByText(
        "Answered 2 questions · 1 left · saved rule RUL-AA22",
      ),
    ).toBeVisible();
  });

  it("keeps the answer, rule name and remaining selection when a question closes, and asks for the rule again", async () => {
    const q1 = makeQuestion(1);
    const q2 = makeQuestion(2);
    let currentItems = [q1, q2];
    const writes: OperationWireValue[] = [];

    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "machinery.needsYou") {
        return {
          ok: true,
          data: {
            totalCount: currentItems.length,
            alertCount: 0,
            missingFactCount: currentItems.length,
            clusterCount: 1,
            items: currentItems,
            groups: currentItems[0]
              ? [
                  {
                    clusterKey: CLUSTER_KEY,
                    kind: "triage_decision",
                    urgency: "missing_fact",
                    count: currentItems.length,
                    sample: currentItems[0],
                  },
                ]
              : [],
          },
        };
      }
      if (operation === "machinery.decideCluster") {
        writes.push(input);
        if (writes.length === 1) {
          // Simulate row 1 changing/closing before submission.
          currentItems = [q2];
          return {
            ok: false,
            error: {
              code: "CONFLICT",
              message: "One question changed before submission",
            },
          };
        }
        return {
          ok: true,
          data: {
            applied: 1,
            skipped: 0,
            remaining: 0,
            ruleShortcode: null,
          },
        };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<ClusterRecords cluster={CLUSTER_KEY} domain="finance" />, {
      wrapper: harness.wrapper,
    });

    expect(await screen.findByText("Classify synthetic row 1?")).toBeVisible();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select all on page" }),
    );
    await chooseAction("Transfer");
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Save as standing rule" }),
    );
    fireEvent.change(screen.getByLabelText("Rule name"), {
      target: { value: "Keep my draft" },
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Apply to 2 selected questions" }),
    );

    expect(
      await screen.findByText("One question changed before submission"),
    ).toBeVisible();
    // Refetch drops the closed row while preserving the user's draft and remaining selection.
    await waitFor(() => {
      expect(screen.queryByText("Classify synthetic row 1?")).toBeNull();
    });
    expect(screen.getByText("Classify synthetic row 2?")).toBeVisible();
    // The rule was chosen for both rows, so it needs a fresh yes for one.
    const saveRule = screen.getByRole("checkbox", {
      name: "Save as standing rule",
    });
    expect(saveRule).toHaveAttribute("aria-checked", "false");
    fireEvent.click(saveRule);
    expect(screen.getByLabelText("Rule name")).toHaveValue("Keep my draft");

    const retrySubmit = screen.getByRole("button", {
      name: "Apply to 1 selected question",
    });
    expect(retrySubmit).toBeEnabled();
    fireEvent.click(retrySubmit);

    await waitFor(() => {
      expect(writes).toHaveLength(2);
    });
    expect(writes[1]).toEqual({
      clusterKey: CLUSTER_KEY,
      actionId: "classify:account_transfer",
      questionIds: [q2.id],
      domain: "finance",
      saveAsStandingRule: true,
      ruleLabel: "Keep my draft",
    });
  });

  /** Serves `open()` a page at a time, as the server would. */
  function serve(
    open: () => NeedsYouQuestionWire[],
    onDecide?: (input: { questionIds: string[] }) => OperationWireValue | null,
  ) {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "machinery.decideCluster") {
        const data = onDecide?.(input as { questionIds: string[] });
        return data
          ? { ok: true, data }
          : {
              ok: false,
              error: { code: "CONFLICT", message: "Something changed" },
            };
      }
      if (operation !== "machinery.needsYou")
        throw new Error(`Unexpected operation ${operation}`);
      const { offset = 0, limit = 50 } = input as {
        offset?: number;
        limit?: number;
      };
      const items = open();
      const page = items.slice(offset, offset + limit);
      return {
        ok: true,
        data: {
          totalCount: items.length,
          alertCount: 0,
          missingFactCount: items.length,
          clusterCount: items.length ? 1 : 0,
          items: page,
          groups: page[0]
            ? [
                {
                  clusterKey: CLUSTER_KEY,
                  kind: page[0].kind,
                  urgency: "missing_fact",
                  count: items.length,
                  sample: page[0],
                },
              ]
            : [],
        },
      };
    });
    render(<ClusterRecords cluster={CLUSTER_KEY} />, {
      wrapper: harness.wrapper,
    });
  }

  it("deselects a question that now asks something else under the same id", async () => {
    let items = [makeQuestion(1), makeQuestion(2)];
    const sent: string[][] = [];
    serve(
      () => items,
      ({ questionIds }) => {
        sent.push(questionIds);
        items = [
          { ...makeQuestion(1), prompt: "Is synthetic row 1 a refund?" },
          // A sibling's new count is not a change to what this one asks.
          { ...makeQuestion(2), clusterCount: 2 },
        ];
        return null;
      },
    );
    expect(await screen.findByText("Classify synthetic row 1?")).toBeVisible();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select all on page" }),
    );
    await chooseAction("Transfer");
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Save as standing rule" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Apply to 2 selected questions" }),
    );

    expect(
      await screen.findByText("Is synthetic row 1 a refund?"),
    ).toBeVisible();
    const row = (n: number) =>
      screen.getByLabelText(`Select ${makeCode("STR", n)}`);
    expect(row(1)).toHaveAttribute("aria-checked", "false");
    expect(row(2)).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("checkbox", { name: "Save as standing rule" }),
    ).toHaveAttribute("aria-checked", "false");

    fireEvent.click(
      screen.getByRole("button", { name: "Apply to 1 selected question" }),
    );
    await waitFor(() => {
      expect(sent).toEqual([[makeId(1), makeId(2)], [makeId(2)]]);
    });
  });

  it("returns to the first page after the last row of page 2 is answered", async () => {
    let items = Array.from({ length: 51 }, (_, i) => makeQuestion(i + 1));
    serve(
      () => items,
      ({ questionIds }) => {
        items = items.filter((item) => !questionIds.includes(item.id));
        return {
          applied: questionIds.length,
          skipped: 0,
          remaining: items.length,
          ruleShortcode: null,
        };
      },
    );
    expect(await screen.findByText("Classify synthetic row 1?")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Classify synthetic row 51?")).toBeVisible();
    fireEvent.click(screen.getByLabelText(`Select ${makeCode("STR", 51)}`));
    await chooseAction("Purchase");
    fireEvent.click(
      screen.getByRole("button", { name: "Apply to 1 selected question" }),
    );

    expect(await screen.findByText("Classify synthetic row 1?")).toBeVisible();
    expect(screen.getByText("Answered 1 question · 50 left")).toBeVisible();
    expect(screen.queryByText("Nothing left in this review group.")).toBeNull();
    await waitFor(() => {
      expect(screen.queryByText("Classify synthetic row 51?")).toBeNull();
    });
  });

  it("offers a duplicate only the group answers the server accepts", async () => {
    const duplicate = (index: number): NeedsYouQuestionWire => ({
      ...makeQuestion(index),
      kind: "duplicate_or_conflict",
      aiSuggestion: undefined,
      secondaryRef: { entity: "sourceTransactionRecord", id: "STR-BB22" },
      actions: [
        ["upload", "upload_evidence", "Upload evidence"],
        ["same", "merge_same", "Same record"],
        ["distinct", "keep_distinct", "Keep separate"],
        ["dismiss", "dismiss", "Dismiss"],
      ].map(([id, kind, label]) => ({
        id,
        kind,
        label,
        standing: false,
      })) as NeedsYouQuestionWire["actions"],
    });
    const uploadOnly = duplicate(2);
    uploadOnly.actions = uploadOnly.actions.slice(0, 1);
    serve(() => [duplicate(1), uploadOnly]);

    const first = await screen.findByLabelText(`Select ${makeCode("STR", 1)}`);
    expect(screen.queryByLabelText(`Select ${makeCode("STR", 2)}`)).toBeNull();
    fireEvent.click(first);
    const trigger = screen.getByRole("combobox", {
      name: "Answer for selected records",
    });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await screen.findByRole("option", { name: "Keep separate" });
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["Keep separate", "Dismiss"]);
  });

  it("never selects a repair question, which the server answers on its own", async () => {
    const choice = { id: "repair:one", label: "This one" };
    const repair = {
      ...makeQuestion(1),
      kind: "triage_decision",
      aiSuggestion: undefined,
      secondaryRef: null,
      parts: [{ title: "Order", reason: "Two match", choices: [choice] }],
      actions: [
        { ...choice, kind: "repair_choice", standing: false },
        { id: "dismiss", kind: "dismiss", label: "Dismiss", standing: false },
      ],
    } satisfies NeedsYouQuestionWire;
    serve(() => [repair]);
    expect(await screen.findByText("Classify synthetic row 1?")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("suggests the AI's rule name only for the answer the AI picked", async () => {
    serve(() => [makeQuestion(1)]);
    fireEvent.click(
      await screen.findByLabelText(`Select ${makeCode("STR", 1)}`),
    );
    const saveRule = () =>
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Save as standing rule" }),
      );
    await chooseAction("Transfer");
    saveRule();
    const name = () => screen.getByLabelText("Rule name");
    expect(name()).toHaveAttribute("placeholder", "Synthetic transfer rule");
    fireEvent.change(name(), { target: { value: "Moves money" } });

    await chooseAction("Purchase");
    expect(screen.queryByLabelText("Rule name")).toBeNull();
    saveRule();
    expect(name()).toHaveAttribute("placeholder", "Optional");
    expect(name()).toHaveValue("");
  });

  it("refuses to call decideCluster when questionIds is empty", async () => {
    const writes: OperationWireValue[] = [];
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation, input) => {
      writes.push({ operation, input });
      return {
        ok: true,
        data: { applied: 0, skipped: 0, remaining: 0, ruleShortcode: null },
      };
    });

    function EmptyProbe() {
      const bulk = useNeedsYouClusterDecision();
      return (
        <button
          type="button"
          onClick={() =>
            bulk.apply({
              clusterKey: CLUSTER_KEY,
              actionId: "classify:account_transfer",
              questionIds: [],
            })
          }
        >
          Trigger empty
        </button>
      );
    }

    render(<EmptyProbe />, { wrapper: harness.wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Trigger empty" }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(writes).toEqual([]);
  });
});
