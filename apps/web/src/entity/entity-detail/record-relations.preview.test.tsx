import { render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  connectionsPreviewOptions,
  RecordConnectedPills,
} from "./record-relations";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => harness?.dispose());

it("sends allowedDirectRelations to the server preview and keeps the All link for uncovered records", async () => {
  await page.viewport(1280, 720);
  harness = createBrowserTestHarness();
  const options = connectionsPreviewOptions("location", "LOC-23456", [
    "parent",
  ]);
  expect(options.queryKey).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        input: expect.objectContaining({
          allowedDirectRelations: ["parent"],
        }),
      }),
    ]),
  );
  harness.queryClient.setQueryData(options.queryKey, {
    views: [
      {
        viewKey: "entity:location",
        title: "Locations",
        targetEntity: "location",
        totalCount: 2,
        evidence: false,
        items: [
          {
            target: {
              entityKind: "location",
              entityId: "LOC-99999",
              label: "Garage",
            },
            paths: [
              [
                {
                  entityKind: "location",
                  entityId: "LOC-23456",
                  label: "Shelf",
                },
                {
                  entityKind: "location",
                  entityId: "LOC-99999",
                  label: "Garage",
                  via: {
                    relationshipKey: "parent",
                    label: "Parent location",
                    sourceKey: "parent",
                    provenance: ["outgoing:Location.parentId"],
                  },
                },
              ],
            ],
            shortestHops: 1,
          },
        ],
      },
    ],
  });

  render(
    <RecordConnectedPills
      entity="location"
      recordId="LOC-23456"
      allowedRelations={["parent"]}
    />,
    { wrapper: harness.wrapper },
  );

  await screen.findByText("Garage");
  // Even when only 1 uncovered pill fits inline (<= 4), the All link stays reachable.
  expect(screen.getByRole("link", { name: /All 2/u })).toHaveAttribute(
    "href",
    "/graph?source=location&id=LOC-23456",
  );
});
