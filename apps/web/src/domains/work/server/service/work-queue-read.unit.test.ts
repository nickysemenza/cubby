import {
  ledgerPartyShortcode,
  projectShortcode,
} from "@cubby/schemas/identifiers";
import type { WorkQueueOut } from "@cubby/schemas/work-queue";
import { describe, expect, it } from "vite-plus/test";

import { projectMemberRecordChecks } from "./work-queue-read";

describe("projectMemberRecordChecks", () => {
  it("returns only canonical check keys, counts, coverage and Cubby path", () => {
    const work: WorkQueueOut = {
      items: [
        {
          key: "quality:vendorAccount:VACCT-2ABC",
          entity: "vendorAccount",
          id: "VACCT-2ABC",
          name: "Private synthetic account name",
          family: "research",
          executor: "agent",
          reason: "Free-form synthetic gap prose https://example.test/raw",
          reasonKeys: ["vendoraccount_display_image", "vendor_account_member"],
          owners: [
            {
              id: ledgerPartyShortcode.parse("LPY-2ABC"),
              name: "Private member name",
            },
          ],
          shared: false,
          gaps: [
            {
              check: "vendoraccount_display_image",
              message:
                "Add a display image for Private synthetic account name.",
            },
          ],
          dataQuality: null,
          amount: 42,
          date: "2026-01-12",
          link: { kind: "record" },
          actions: [
            {
              id: "open-list",
              label: "Open synthetic action",
              scope: "item",
              target: "item",
            },
          ],
          displayImages: [],
        },
        {
          key: "needs-you:VACCT-2ABC",
          entity: "vendorAccount",
          id: "VACCT-2ABC",
          name: "Private synthetic account name",
          family: "account",
          executor: "human",
          reason: "Another private sentence",
          reasonKeys: ["vendoraccount_display_image", "account-verification"],
          owners: [],
          shared: false,
          gaps: [],
          dataQuality: null,
          amount: null,
          date: null,
          link: { kind: "record" },
          actions: [],
          displayImages: [],
        },
      ],
      meta: {
        incompleteProjectIds: [projectShortcode.parse("PRJ-9ZZZ")],
        incompleteDiagnosticSources: [
          {
            key: "orphanedProducts",
            state: "stale",
            pending: true,
            error: "Synthetic stack trace https://internal.example.test/debug",
            computedAt: "2026-01-12T00:00:00Z",
          },
        ],
        incompleteSources: [
          {
            source: "research:vendor",
            label: "Synthetic vendor research",
            count: 2,
            message: "Derived-data pass still pending for Private vendor.",
          },
        ],
      },
    };

    const result = projectMemberRecordChecks(
      "vendorAccount",
      "VACCT-2ABC",
      work,
    );
    expect(result).toEqual({
      entity: "vendorAccount",
      id: "VACCT-2ABC",
      href: "/vendor-accounts/VACCT-2ABC",
      checks: [
        "account-verification",
        "vendor_account_member",
        "vendoraccount_display_image",
      ],
      counts: {
        checks: 3,
        rows: 2,
        byExecutor: {
          automatic: 0,
          agent: 1,
          human: 1,
          external: 0,
        },
      },
      coverage: {
        complete: false,
        incompleteProjectCount: 1,
        incompleteDiagnosticSources: [
          { key: "orphanedProducts", state: "stale", pending: true },
        ],
        incompleteSources: [{ source: "research:vendor", count: 2 }],
      },
    });

    const serialized = JSON.stringify(result);
    for (const forbidden of [
      "Private synthetic account name",
      "Private member name",
      "LPY-2ABC",
      "PRJ-9ZZZ",
      "https://",
      "Free-form synthetic",
      "Synthetic stack trace",
      "Synthetic vendor research",
      "Derived-data pass",
      "Open synthetic action",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("marks coverage complete when no incomplete sources or projects are reported", () => {
    const result = projectMemberRecordChecks("task", "TSK-2ABC", {
      items: [],
      meta: {},
    });
    expect(result).toEqual({
      entity: "task",
      id: "TSK-2ABC",
      href: "/tasks/TSK-2ABC",
      checks: [],
      counts: {
        checks: 0,
        rows: 0,
        byExecutor: { automatic: 0, agent: 0, human: 0, external: 0 },
      },
      coverage: {
        complete: true,
        incompleteProjectCount: 0,
        incompleteDiagnosticSources: [],
        incompleteSources: [],
      },
    });
  });
});
