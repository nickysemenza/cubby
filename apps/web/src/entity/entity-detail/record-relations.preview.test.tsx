import type { ConnectedRecordsPreviewOutput } from "@cubby/schemas/connected-records";
import { render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  connectionMapBand,
  connectionsPreviewOptions,
  RecordConnectedPills,
} from "./record-relations";

const SYNTHETIC_IMAGE = {
  url: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Crect width='16' height='16' fill='%234a7c59'/%3E%3C/svg%3E",
};

const SOURCE_NODE = {
  entityKind: "image" as const,
  entityId: "IMG-23456",
  label: "IMG-23456",
};

const previewFixture: ConnectedRecordsPreviewOutput = {
  views: [
    {
      viewKey: "entity:imageJob",
      title: "Image jobs",
      targetEntity: "imageJob",
      totalCount: 3,
      evidence: false,
      items: [
        {
          target: {
            entityKind: "imageJob",
            entityId: "IMJ-23456",
            label: "describe_image",
            image: SYNTHETIC_IMAGE,
          },
          paths: [
            [
              SOURCE_NODE,
              {
                entityKind: "imageJob",
                entityId: "IMJ-23456",
                label: "describe_image",
              },
            ],
          ],
          shortestHops: 1,
        },
        {
          target: {
            entityKind: "imageJob",
            entityId: "IMJ-23457",
            label: "identify_image",
            image: SYNTHETIC_IMAGE,
          },
          paths: [
            [
              SOURCE_NODE,
              {
                entityKind: "imageJob",
                entityId: "IMJ-23457",
                label: "identify_image",
              },
            ],
          ],
          shortestHops: 1,
        },
        {
          target: {
            entityKind: "imageJob",
            entityId: "IMJ-23458",
            label: "subject_lift",
            image: SYNTHETIC_IMAGE,
          },
          paths: [
            [
              SOURCE_NODE,
              {
                entityKind: "imageJob",
                entityId: "IMJ-23458",
                label: "subject_lift",
              },
            ],
          ],
          shortestHops: 1,
        },
      ],
    },
    {
      viewKey: "entity:gardenEntry",
      title: "Garden log",
      targetEntity: "gardenEntry",
      totalCount: 11,
      evidence: false,
      items: [
        {
          target: {
            entityKind: "gardenEntry",
            entityId: "GDE-23456",
            label: "Harvest · 2026-12-05 · Raised bed 1",
            image: SYNTHETIC_IMAGE,
          },
          paths: [
            [
              SOURCE_NODE,
              {
                entityKind: "gardenEntry",
                entityId: "GDE-23456",
                label: "Harvest · 2026-12-05 · Raised bed 1",
              },
            ],
          ],
          shortestHops: 1,
        },
        {
          target: {
            entityKind: "gardenEntry",
            entityId: "GDE-23457",
            label: "Harvest · 2026-12-05 · Raised bed 1",
            image: SYNTHETIC_IMAGE,
          },
          paths: [
            [
              SOURCE_NODE,
              {
                entityKind: "gardenEntry",
                entityId: "GDE-23457",
                label: "Harvest · 2026-12-05 · Raised bed 1",
              },
            ],
          ],
          shortestHops: 1,
        },
        {
          target: {
            entityKind: "gardenEntry",
            entityId: "GDE-23458",
            label: "Harvest · 2026-12-05 · Raised bed 2",
            image: SYNTHETIC_IMAGE,
          },
          paths: [
            [
              SOURCE_NODE,
              {
                entityKind: "gardenEntry",
                entityId: "GDE-23458",
                label: "Harvest · 2026-12-05 · Raised bed 2",
              },
            ],
          ],
          shortestHops: 1,
        },
      ],
    },
    {
      viewKey: "entity:device",
      title: "Devices",
      targetEntity: "device",
      totalCount: 0,
      evidence: false,
      items: [],
    },
    {
      viewKey: "entity:meal",
      title: "Meals",
      targetEntity: "meal",
      totalCount: 0,
      evidence: false,
      items: [],
    },
  ],
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
afterEach(() => harness?.dispose());

function renderConnectionMap(
  preview: ConnectedRecordsPreviewOutput,
  width: number,
) {
  harness = createBrowserTestHarness();
  const options = connectionsPreviewOptions("image", "IMG-23456");
  harness.queryClient.setQueryData(options.queryKey, preview);
  const band = connectionMapBand(harness.queryClient, {
    entity: "image",
    recordId: "IMG-23456",
    relations: [],
  });
  expect(band).not.toBeNull();

  render(
    <div className="@container/record p-4" style={{ width }}>
      {band?.headerAction}
      {band?.content}
    </div>,
    { wrapper: harness.wrapper },
  );
}

it("keeps image-backed connection pills on one line without overlapping neighboring rows", async () => {
  await page.viewport(1280, 720);
  renderConnectionMap(previewFixture, 920);
  const rows = await screen.findAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(screen.queryByText(/This image/i)).toBeNull();
  expect(screen.getByLabelText("Open the connections graph")).toHaveAttribute(
    "href",
    "/graph?source=image&id=IMG-23456",
  );
  const [imageJobsRow, gardenLogRow] = rows;
  const notLinked = screen.getByText("Not linked").parentElement!;

  const imageJobsRect = imageJobsRow!.getBoundingClientRect();
  const gardenLogRect = gardenLogRow!.getBoundingClientRect();
  expect(gardenLogRect.height).toBe(22);
  const notLinkedRect = notLinked.getBoundingClientRect();
  const pills = Array.from(
    gardenLogRow!.querySelectorAll<HTMLElement>("[data-entity-pill]"),
  );
  expect(pills).toHaveLength(3);

  for (const pill of pills) {
    const pillRect = pill.getBoundingClientRect();
    expect(pillRect.height).toBeLessThanOrEqual(gardenLogRect.height);
    expect(pillRect.top).toBeGreaterThanOrEqual(imageJobsRect.bottom - 0.5);
    expect(pillRect.bottom).toBeLessThanOrEqual(notLinkedRect.top + 0.5);
  }
});

it("truncates the first ledger party pill without an image in a narrow pane", async () => {
  await page.viewport(360, 720);
  const target = {
    entityKind: "ledgerParty" as const,
    entityId: "LPY-23456",
    label: "Example Community Garden Volunteer Association",
  };
  renderConnectionMap(
    {
      views: [
        {
          viewKey: "entity:ledgerParty",
          title: "People",
          targetEntity: "ledgerParty",
          totalCount: 1,
          evidence: false,
          items: [{ target, paths: [[SOURCE_NODE, target]], shortestHops: 1 }],
        },
      ],
    },
    360,
  );

  const row = await screen.findByRole("listitem");
  const title = screen.getByText(target.label);
  const pill = title.closest("[data-entity-pill]");
  expect(pill).not.toBeNull();
  const bounds = row.getBoundingClientRect();
  const pillBounds = pill!.getBoundingClientRect();
  expect(pillBounds.height).toBeLessThanOrEqual(22);
  expect(pillBounds.top).toBeGreaterThanOrEqual(bounds.top - 0.5);
  expect(pillBounds.bottom).toBeLessThanOrEqual(bounds.bottom + 0.5);
  expect(title.clientWidth).toBeGreaterThan(0);
  expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
  expect(getComputedStyle(title).textOverflow).toBe("ellipsis");
});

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
