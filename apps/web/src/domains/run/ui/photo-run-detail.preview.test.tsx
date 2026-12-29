import { retryImageProcessingInput } from "@cubby/schemas/activity";
import {
  imageShortcode,
  inventoryShortcode,
  locationShortcode,
  productShortcode,
  shortcode,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import { locationPickerItemOut } from "@cubby/schemas/location";
import {
  photoProductCandidate,
  photoProductEvidence,
  photoRunCandidatesResponse,
  reviewPhotoGroupsOutput,
} from "@cubby/schemas/photo-import-run";
import type {
  PhotoGroupProposal,
  PhotoGroupProposalGroup,
  PhotoRunImage,
  PhotoRunReview,
} from "@cubby/schemas/photo-import-run";
import { productListInventoryEntryOut } from "@cubby/schemas/product";
import { render, screen, waitFor, within } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { photoImportContract } from "~/domains/photo-import/photo-import.contract";
import { installFeatures } from "~/domains/registry";
import type { RunDetail } from "~/domains/run/run.contract";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { photoImport } from "~/integrations/tanstack-query/generated/domains/photoImport.gen";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { mock } from "~/lib/test/mock-schema";
import { syntheticEndedRunHealth } from "~/lib/test/run-health.fixtures";
import { Unfolded } from "~/ui/surfaces/disclosure";

import { PhotoImportRunView, PhotoRunGroupingAction } from "./photo-run-detail";

installFeatures();
await ensureEntityWebPlugin("run");
const initialUrl = window.location.href;

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: (() => void) | undefined;

/** Answer every operation with `data`, as candidate reads expect. */
const answerOperations = (data: OperationWireValue) => {
  restoreDispatch = overrideOperationDispatch(async () => ({ ok: true, data }));
};

// "RUN-4K7M" is the one synthetic shortcode body AGENTS.md sanctions for
// outward-facing examples, and it also satisfies the real shortcode format
// the `runId` filter validates against.
const RUN_ID = shortcode("RUN-4K7M");

const run: RunDetail = {
  publicId: RUN_ID,
  purpose: "photo_inventory",
  status: "completed",
  trigger: "manual",
  attempt: 1,
  cause: "member_request",
  parentRunId: null,
  startedAt: "2026-09-20T16:00:00.000Z",
  endedAt: "2026-09-20T16:05:00.000Z",
  ordersSeen: 0,
  imported: 0,
  updated: 0,
  skipped: 0,
  failureCode: null,
  notes: "Fall closet batch, top shelf",
  retirementReason: null,
  predecessorRunPublicId: null,
  restartInputs: null,
  successorRunPublicId: null,
  coordinatorModel: null,
  skillRevision: null,
  runtimeRevision: null,
  agentModelMs: 0,
  source: { kind: "manual", vendorName: null },
  actor: {
    name: null,
    ledgerParty: { id: "LPY-4K7M", name: "Fixture household member" },
  },
  controllingMembers: [],
  health: syntheticEndedRunHealth,
  controlHistory: [],
  vendorAccount: null,
  dispatch: {
    eventId: null,
    state: "pending",
    error: null,
    coordinatorStartedAt: null,
  },
  affectedPurchases: [],
  reportedWork: [],
  operations: [],
  preparedOrders: [],
  targets: [
    {
      id: "target-1",
      targetType: "image",
      targetShortcode: null,
      targetName: null,
      sourceId: null,
      sourceLabel: null,
      vendorAccountLabel: null,
      state: "completed",
      fingerprint: null,
      outcome: "attached",
      warning: null,
      diff: null,
      completedAt: "2026-09-20T16:04:00.000Z",
    },
    {
      id: "target-2",
      targetType: "image",
      targetShortcode: null,
      targetName: null,
      sourceId: null,
      sourceLabel: null,
      vendorAccountLabel: null,
      state: "completed",
      fingerprint: null,
      outcome: "attached",
      warning: null,
      diff: null,
      completedAt: "2026-09-20T16:04:30.000Z",
    },
    {
      id: "target-3",
      targetType: "image",
      targetShortcode: null,
      targetName: null,
      sourceId: null,
      sourceLabel: null,
      vendorAccountLabel: null,
      state: "pending",
      fingerprint: null,
      outcome: null,
      warning: null,
      diff: null,
      completedAt: null,
    },
  ],
  progress: [],
  latestProgress: null,
};

// Native state tests need a decodable local image, not an unreachable CDN.
const photoDataUrl = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="gray"/></svg>')}`;

const photo = (
  id: string,
  position: number,
  targetState: PhotoRunImage["targetState"],
  text: {
    description?: string;
    recognizedText?: string;
    cutout?: boolean;
    deviceWorkState?: PhotoRunImage["deviceWorkState"];
  },
): PhotoRunImage => ({
  id: imageShortcode.parse(id),
  position,
  capturedAt: null,
  capturedAtOffsetMinutes: null,
  targetState,
  skipReason: null,
  originalUrl: `${photoDataUrl}#${id}`,
  cutoutUrl: text.cutout ? `${photoDataUrl}#${id}-cutout` : null,
  cutout: null,
  describe: null,
  describeStartedAt: null,
  describeCompletedAt: null,
  describeAttemptMs: null,
  describeWaitingMs: null,
  localAnalysisReady: Boolean(text.recognizedText),
  cutoutReason: null,
  describeReason: null,
  description: text.description ?? null,
  recognizedText: text.recognizedText ?? null,
  deviceWorkState: text.deviceWorkState ?? null,
  deviceWorkError: null,
  deviceWorkAttempts: 0,
});

const review: PhotoRunReview = {
  lifecycle: {
    processor: null,
    phase: "completed",
    plannedImageCount: null,
    openBatchCount: 0,
    finalizedImageCount: 3,
    describedImageCount: 2,
    failedImageIds: [],
    skippedImageCount: 0,
    proposedGroupCount: 0,
    committedGroupCount: 0,
    dispatchError: null,
  },
  review: {
    runId: RUN_ID,
    runStatus: "completed",
    proposals: [],
    unassignedImageIds: [],
  },
  images: [
    photo("IMG-4K7M", 1, "completed", {
      description: "A folded sweater",
      cutout: true,
    }),
    photo("IMG-4K7N", 2, "completed", { recognizedText: "Patagonia\nSize M" }),
    photo("IMG-4K7P", 3, "pending", {}),
  ],
};

const committedSweater: PhotoGroupProposal = {
  groupKey: "fixture-sweater",
  state: "committed",
  origin: null,
  images: [
    { id: shortcode("IMG-4K7M"), purpose: "item" },
    { id: shortcode("IMG-4K7N"), purpose: "label" },
  ],
  skip: [],
  product: { kind: "create", create: { name: "Fixture sweater" } },
  committedProduct: {
    id: shortcode("PRD-4K7M"),
    name: "Fixture sweater",
    coverUrl: null,
  },
  inventory: null,
  evidence: null,
  conflict: null,
  lastError: null,
  missingImageCount: 0,
  steps: [],
  blockedReason: null,
  committedAt: "2026-09-20T16:04:00.000Z",
  updatedAt: "2026-09-20T16:04:00.000Z",
};

beforeEach(async () => {
  await page.viewport(1440, 900);
  harness = createBrowserTestHarness();
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    review,
  );
});

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness.dispose();
  window.history.replaceState(null, "", initialUrl);
  vi.unstubAllGlobals();
});

describe("PhotoImportRunView", () => {
  it("points a superseded Run at the successor's pending groups instead of listing ungrouped photos", async () => {
    const successorId = shortcode("RUN-5K8N");
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      {
        ...review,
        review: {
          ...review.review,
          unassignedImageIds: review.images.map((image) => image.id),
        },
      },
    );
    harness.queryClient.setQueryData(
      runOperations.work.queryKey({ runId: successorId }),
      {
        ...run,
        publicId: successorId,
        predecessorRunPublicId: RUN_ID,
        status: "needs_review",
      } satisfies RunDetail,
    );
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: successorId }),
      {
        ...review,
        review: {
          runId: successorId,
          runStatus: "needs_review",
          proposals: [
            {
              ...committedSweater,
              state: "proposed",
              committedProduct: null,
              committedAt: null,
            },
          ],
          unassignedImageIds: [],
        },
      } satisfies PhotoRunReview,
    );

    render(
      <PhotoImportRunView
        run={{ ...run, successorRunPublicId: successorId }}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      await screen.findByRole("link", {
        name: `Grouping continued in ${successorId}`,
      }),
    ).toHaveAttribute("href", `/runs/${successorId}`);
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.getByText("1 group awaiting approval")).toBeInTheDocument();
    expect(screen.queryByLabelText("Not in a group")).not.toBeInTheDocument();
    expect(screen.queryByText(/photos not in a group/)).not.toBeInTheDocument();
  });

  it("keeps approval available for unresolved photos on a stopped review run", async () => {
    const stoppedReview: PhotoRunReview = {
      ...review,
      review: {
        ...review.review,
        runStatus: "needs_review",
        proposals: [
          {
            groupKey: "fixture-shirt",
            origin: null,
            state: "proposed",
            images: [{ id: shortcode("IMG-4K7P"), purpose: "item" }],
            skip: [],
            product: { kind: "create", create: { name: "Fixture shirt" } },
            review: {
              observedName: "Fixture shirt",
              unresolvedReason: null,
              stockIntent: "evidence",
            },
            committedProduct: null,
            inventory: null,
            evidence: null,
            conflict: null,
            lastError: null,
            missingImageCount: 0,
            steps: [],
            blockedReason: null,
            committedAt: null,
            updatedAt: "2026-09-20T16:04:00.000Z",
          },
        ],
      },
      images: review.images.map((image) =>
        image.id === "IMG-4K7P"
          ? { ...image, targetState: "unresolved" }
          : image,
      ),
    };
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      stoppedReview,
    );
    render(<PhotoImportRunView run={{ ...run, status: "needs_review" }} />, {
      wrapper: harness.wrapper,
    });

    await userEvent.click(
      await screen.findByRole("button", { name: "Fixture shirt" }),
    );
    expect(
      await screen.findByRole("button", { name: /Create product and/ }),
    ).toBeEnabled();
    expect(
      screen.queryByText(/photos that can no longer be reviewed/),
    ).not.toBeInTheDocument();
  });

  it.each(["external", "cubby"] as const)(
    "keeps %s handoff or retry available after reopening a Run with committed groups",
    async (processor) => {
      const reopened: PhotoRunReview = {
        ...review,
        lifecycle: {
          ...review.lifecycle,
          processor,
          phase:
            processor === "external" ? "ready_for_handoff" : "needs_attention",
          dispatchError:
            processor === "cubby"
              ? "Connect the Cubby agent before grouping"
              : null,
        },
        review: {
          ...review.review,
          runStatus: "running",
          proposals: [committedSweater],
        },
      };
      harness.queryClient.setQueryData(
        photoImport.review.queryKey({ runId: RUN_ID }),
        reopened,
      );
      render(<PhotoImportRunView run={{ ...run, status: "running" }} />, {
        wrapper: harness.wrapper,
      });
      expect(
        screen.getByRole("button", {
          name:
            processor === "external"
              ? "Copy prompt for Claude/Codex"
              : "Start grouping",
        }),
      ).toBeEnabled();
      if (processor !== "cubby") return;
      expect(
        screen.getByText("Connect the Cubby agent before grouping"),
      ).toBeVisible();
    },
  );

  it("starts grouping when the completed iPhone upload opens its review link", async () => {
    window.history.replaceState(null, "", "/runs/RUN-4K7M?startGrouping=1");
    const operations: string[] = [];
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      operations.push(operation);
      return { ok: true, data: { runId: RUN_ID, started: true } };
    });

    render(
      <PhotoImportRunView run={{ ...run, status: "running", endedAt: null }} />,
      { wrapper: harness.wrapper },
    );

    await waitFor(() =>
      expect(
        operations.filter((name) => name === "photoImport.startGrouping"),
      ).toHaveLength(1),
    );
  });

  it("keeps grouping disabled after a failed readiness read", async () => {
    window.history.replaceState(null, "", "/runs/RUN-4K7M?startGrouping=1");
    const queryKey = photoImport.review.queryKey({ runId: RUN_ID });
    harness.queryClient.removeQueries({ queryKey });
    const starts = vi.fn();
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "photoImport.review")
        throw new Error("Review unavailable");
      if (operation === "photoImport.startGrouping") {
        starts();
        return { ok: true, data: { runId: RUN_ID, started: true } };
      }
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<PhotoRunGroupingAction run={{ ...run, status: "running" }} />, {
      wrapper: harness.wrapper,
    });

    await waitFor(() =>
      expect(harness.queryClient.getQueryState(queryKey)?.status).toBe("error"),
    );
    expect(
      screen.getByRole("button", { name: "Start grouping" }),
    ).toBeDisabled();
    expect(starts).not.toHaveBeenCalled();
  });

  // Regression: a coordinator started while descriptions were still queued
  // saw bare photos and stopped for review without grouping any of them.
  it("waits for photo descriptions before starting grouping", async () => {
    window.history.replaceState(null, "", "/runs/RUN-4K7M?startGrouping=1");
    const describing: PhotoRunReview = {
      ...review,
      review: { ...review.review, proposals: [] },
      images: review.images.map((image) => ({
        ...image,
        targetState: "pending",
        describe: "pending",
      })),
    };
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      describing,
    );
    const operations: string[] = [];
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      operations.push(operation);
      return {
        ok: true,
        data: { runId: RUN_ID, started: true, waitingForAnalysis: 0 },
      };
    });

    render(
      <PhotoImportRunView
        run={{
          ...run,
          status: "running",
          endedAt: null,
          targets: run.targets.map((target) => ({
            ...target,
            state: "pending",
          })),
        }}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      await screen.findByText(/Grouping starts once descriptions are ready/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start grouping" }),
    ).toBeDisabled();
    expect(
      screen.queryByText(/The agent is preparing item groups/),
    ).not.toBeInTheDocument();
    expect(
      operations.filter((name) => name === "photoImport.startGrouping"),
    ).toHaveLength(0);
  });

  it("keeps pending descriptions processing automatically", async () => {
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      {
        ...review,
        review: { ...review.review, proposals: [] },
        images: review.images.map((image) => ({
          ...image,
          targetState: "pending" as const,
          describe: "pending" as const,
        })),
      } satisfies PhotoRunReview,
    );

    render(
      <PhotoImportRunView
        run={{
          ...run,
          status: "running",
          endedAt: null,
          targets: run.targets.map((target) => ({
            ...target,
            state: "pending",
          })),
        }}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      await screen.findByText(/Grouping starts once descriptions are ready/),
    ).toBeInTheDocument();
  });

  // The run's status, owner, times and notes render in the generic Run
  // detail's hero and overview; this slot owns only the worklist.
  it("shows the progress tally and every run photo with its cutout and description", async () => {
    render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
    await userEvent.click(
      await screen.findByRole("button", { name: /^Photos$/ }),
    );

    expect(await screen.findByText("Progress")).toBeInTheDocument();

    // Progress tally derived from `run.targets`, not from the review fetch.
    const progress = screen.getByText("Progress").closest("section");
    if (!progress) throw new Error("Photo progress section is missing");
    expect(within(progress).getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "2",
    );
    expect(progress).toHaveTextContent("2 of 3 photos settled");
    await userEvent.click(
      within(progress).getByRole("button", { name: "Processing details" }),
    );
    expect(progress).toHaveTextContent("Device analysis · optional");
    expect(progress).toHaveTextContent("Cloud description");
    expect(progress).toHaveTextContent("Subject lift · optional");

    // Every run photo is a row linking to its image, with the cutout beside
    // the original once the device has produced one.
    expect(
      await screen.findByRole("link", { name: "Open photo IMG-4K7M" }),
    ).toHaveAttribute("href", "/images/IMG-4K7M");
    expect(
      screen.getByRole("link", { name: "Open photo IMG-4K7P" }),
    ).toBeInTheDocument();
    expect(screen.getByAltText("Cutout of IMG-4K7M")).toBeInTheDocument();
    expect(screen.queryByAltText("Cutout of IMG-4K7N")).not.toBeInTheDocument();

    // The description wins; without one, only the OCR text's first line shows.
    expect(screen.getByText("A folded sweater")).toBeInTheDocument();
    expect(screen.getByText("Patagonia")).toBeInTheDocument();
    expect(screen.queryByText("Size M")).not.toBeInTheDocument();
    expect(screen.getByText("Device: Done")).toBeInTheDocument();
    expect(screen.getAllByText("Device: Not received")).toHaveLength(2);
  });

  it("does not invent a skipped result for an unqueued label photo", async () => {
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      {
        ...review,
        review: {
          ...review.review,
          proposals: [committedSweater],
        },
        images: review.images.map((image) =>
          image.id === "IMG-4K7N"
            ? {
                ...image,
                cutout: null,
                cutoutReason: null,
              }
            : image,
        ),
      } satisfies PhotoRunReview,
    );
    render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
    await userEvent.click(
      await screen.findByRole("button", { name: /^Photos$/ }),
    );

    const labelRow = screen
      .getByRole("link", { name: "Open photo IMG-4K7N" })
      .closest("tr");
    if (!labelRow) throw new Error("Expected label photo row");
    expect(
      within(labelRow).getByText("Cutout: not queued"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Cutout: Skipped")).not.toBeInTheDocument();
  });

  it("holds approval while cloud description runs, then enables it without waiting for device analysis or cutout", async () => {
    const pendingReview: PhotoRunReview = {
      ...review,
      review: {
        ...review.review,
        runStatus: "running",
        proposals: [
          {
            groupKey: "fixture-sweater",
            origin: null,
            state: "proposed",
            images: [{ id: shortcode("IMG-4K7P"), purpose: "item" }],
            skip: [],
            product: { kind: "create", create: { name: "Fixture sweater" } },
            review: {
              observedName: "Fixture sweater",
              unresolvedReason: null,
              stockIntent: "evidence",
            },
            committedProduct: null,
            inventory: null,
            evidence: null,
            conflict: null,
            lastError: null,
            missingImageCount: 0,
            steps: [],
            blockedReason: "AI description is still processing or needs retry",
            committedAt: null,
            updatedAt: "2026-09-20T16:04:00.000Z",
          },
        ],
      },
      images: review.images.map((image) =>
        image.id === "IMG-4K7P"
          ? { ...image, describe: "leased", cutout: "waiting_for_device" }
          : image,
      ),
    };
    const key = photoImport.review.queryKey({ runId: RUN_ID });
    harness.queryClient.setQueryData(key, pendingReview);
    answerOperations({ groups: [] });
    render(
      <PhotoImportRunView run={{ ...run, status: "running", endedAt: null }} />,
      { wrapper: harness.wrapper },
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "Fixture sweater" }),
    );
    const approveItem = await screen.findByRole("button", {
      name: /Create product and/,
    });
    expect(approveItem).toBeDisabled();
    expect(
      screen.getByText(/Approval waits for the AI description/),
    ).toBeInTheDocument();

    harness.queryClient.setQueryData(key, {
      ...pendingReview,
      review: {
        ...pendingReview.review,
        proposals: pendingReview.review.proposals.map((proposal) => ({
          ...proposal,
          blockedReason: null,
        })),
      },
      images: pendingReview.images.map((image) =>
        image.id === "IMG-4K7P" ? { ...image, describe: "ready" } : image,
      ),
    } satisfies PhotoRunReview);
    await waitFor(() => expect(approveItem).toBeEnabled());
  });
});

const proposedSweater: PhotoGroupProposal = {
  ...committedSweater,
  state: "proposed",
  committedProduct: null,
  committedAt: null,
  images: [{ id: shortcode("IMG-4K7M"), purpose: "item" }],
};

function presentProposal(proposal = proposedSweater) {
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      review: { ...review.review, proposals: [proposal] },
      images: review.images.map((image) => ({
        ...image,
        targetState: "pending",
        describe: "ready",
      })),
    } satisfies PhotoRunReview,
  );
}

async function openCard(name: string | RegExp = "Fixture sweater") {
  await userEvent.click(await screen.findByRole("button", { name }));
}

it("retries a failed candidate read without disabling approval", async () => {
  await page.viewport(402, 874);
  presentProposal();
  let calls = 0;
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation !== "photoImport.candidatesBatch")
      throw new Error(`Unexpected operation ${operation}`);
    calls++;
    return {
      ok: true,
      data: photoRunCandidatesResponse.parse({
        groups: [
          {
            groupKey: proposedSweater.groupKey,
            status: calls === 1 ? "failed" : "ready",
            error:
              calls === 1
                ? 'Failed query: insert into "Synthetic" values ($1) params: fixture'
                : null,
            candidates: [],
            rejectedCandidates: [],
            selectedComparison: null,
          },
        ],
      }),
    };
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard();
  expect(
    await screen.findByText("Couldn't check for matching Products."),
  ).toBeVisible();
  expect(screen.queryByText(/Failed query/)).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /Create product and/ }),
  ).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No matches found")).toBeVisible();
  expect(screen.queryByText(/Couldn't check/)).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /Create product and/ }),
  ).toBeEnabled();
  expect(calls).toBe(2);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(402);
});

it("keeps a weak candidate folded instead of presenting a duplicate warning", async () => {
  presentProposal();
  const candidate = mock(photoProductCandidate, {
    overrides: {
      id: productShortcode.parse("PRD-4K7M"),
      name: "Synthetic related sweater",
      duplicateStrength: "weak",
      proofTier: "candidate",
      provenBasis: null,
      coverUrl: null,
      match: {
        source: "catalog_name",
        sharedNameTerms: ["sweater"],
        brandMatches: false,
      },
    },
  });
  answerOperations(
    photoRunCandidatesResponse.parse({
      groups: [
        {
          groupKey: proposedSweater.groupKey,
          status: "ready",
          error: null,
          candidates: [candidate],
          rejectedCandidates: [],
          selectedComparison: null,
        },
      ],
    }),
  );
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard();
  expect(await screen.findByText("1 to compare")).toBeVisible();
  expect(screen.queryByText(candidate.name)).not.toBeInTheDocument();
  expect(screen.queryByText(/Possible duplicate:/)).not.toBeInTheDocument();
  await userEvent.click(screen.getByText("Choose a different Product"));
  await waitFor(() => expect(screen.getByText(candidate.name)).toBeVisible());
  expect(
    screen.getByRole("button", { name: /Create product and/ }),
  ).toBeEnabled();
});

it.each([
  ["desktop", 1440, 900],
  ["phone", 402, 874],
] as const)(
  "leads with photos and the open question on %s, folding other corrections until wanted",
  async (_name, width, height) => {
    await page.viewport(width, height);
    const claim = "Synthetic visual claim";
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      {
        ...review,
        review: {
          ...review.review,
          proposals: [
            {
              ...proposedSweater,
              images: committedSweater.images,
              product: {
                kind: "create",
                create: { name: "Fixture sweater", color: "White" },
              },
              review: {
                observedName: "Fixture sweater",
                stockIntent: "evidence",
                unresolvedReason: "Synthetic unread brand tag",
              },
            },
          ],
        },
        images: review.images.map((image) => ({
          ...image,
          targetState: "pending",
          describe: "ready",
          descriptionEvidence: {
            description: "Synthetic description",
            claims: [{ text: claim, evidenceKind: "visual" }],
            missingReason: null,
            authority: "analysis",
            correction: null,
          },
        })),
      },
    );
    const saves: unknown[] = [];
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "photoImport.candidatesBatch")
        return { ok: true, data: { groups: [] } };
      if (operation !== "photoImport.saveGroups")
        throw new Error(`Unexpected operation ${operation}`);
      saves.push(input);
      throw new Error("Synthetic save rejected");
    });
    // The Run page prints ordinary disclosures open, as this wrapper does.
    render(
      <Unfolded>
        <PhotoImportRunView run={run} />
      </Unfolded>,
      { wrapper: harness.wrapper },
    );
    await openCard();

    const question = await screen.findByText("Synthetic unread brand tag");
    const name = screen.getByRole("textbox", { name: "New product name" });
    expect(
      question.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const card = within(
      document.querySelector<HTMLElement>("[data-photo-group]")!,
    );
    expect(card.getByLabelText("Label text")).toHaveTextContent("Patagonia");
    expect(card.queryByText(claim)).not.toBeInTheDocument();
    expect(card.queryByRole("textbox", { name: "Fit" })).toBeNull();
    // A folded value that approval will save is still named.
    expect(card.getByText("White")).toBeVisible();

    await userEvent.click(card.getByText("Choose a different Product"));
    const picker = () =>
      card.queryByRole("combobox", { name: "existing product" });
    const choice = within(card.getByRole("group", { name: "Product choice" }));
    expect(picker()).toBeNull();
    await userEvent.click(choice.getByRole("button", { name: "Existing" }));
    expect(picker()).toBeVisible();
    await userEvent.click(choice.getByRole("button", { name: "New" }));
    expect(picker()).toBeNull();
    expect(saves).toEqual([]);

    // A rejected edit keeps its fold open so the reviewer can fix it.
    await userEvent.click(card.getByText("More details"));
    const fit = card.getByRole("textbox", { name: "Fit" });
    await userEvent.type(fit, "Relaxed");
    await userEvent.click(card.getByText("More details"));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(fit).toBeVisible();
    expect(fit).toHaveValue("Relaxed");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  },
);

it.each(["description", "cutout"] as const)(
  "treats %s failure according to the server approval boundary",
  async (failure) => {
    const proposal = {
      ...proposedSweater,
      blockedReason:
        failure === "description" ? "AI description needs retry" : null,
    };
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      {
        ...review,
        review: { ...review.review, proposals: [proposal] },
        images: review.images.map((image) => ({
          ...image,
          targetState: "pending",
          describe: failure === "description" ? "failed" : "ready",
          describeReason:
            failure === "description" ? "Synthetic description failure" : null,
          cutout: failure === "cutout" ? "failed" : null,
          cutoutReason:
            failure === "cutout" ? "Synthetic cutout failure" : null,
        })),
      } satisfies PhotoRunReview,
    );
    answerOperations({ groups: [] });
    render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
    await openCard();
    const notice = await screen.findByText(
      failure === "description"
        ? /Description failed: Synthetic description failure/
        : /Optional cutout failed: Synthetic cutout failure/,
    );
    expect(notice).toBeVisible();
    expect(
      within(notice).getByRole("link", { name: "Open photo to retry" }),
    ).toHaveAttribute("href", "/images/IMG-4K7M");
    const approve = screen.getByRole("button", { name: /Create product and/ });
    expect(approve).toHaveProperty("disabled", failure === "description");
  },
);

it("shows exact-identifier evidence without hiding a conflicting size", async () => {
  const observedName = "Synthetic work boots size 7";
  presentProposal({
    ...proposedSweater,
    product: { kind: "create", create: { name: observedName } },
  });
  const candidate = mock(photoProductCandidate, {
    overrides: {
      id: productShortcode.parse("PRD-4K7M"),
      name: "Synthetic work boots size 9",
      duplicateStrength: "strong",
      proofTier: "inferred",
      provenBasis: null,
      coverUrl: null,
      match: {
        source: "catalog_name",
        sharedNameTerms: ["boots"],
        brandMatches: false,
        matchedIdentifiers: ["EXAMPLE-7744"],
        variant: {
          color: { relation: "same" },
          size: { relation: "different" },
          evidence: {
            firstTitle: observedName,
            secondTitle: "Synthetic work boots size 9",
          },
        },
      },
    },
  });
  answerOperations(
    photoRunCandidatesResponse.parse({
      groups: [
        {
          groupKey: proposedSweater.groupKey,
          status: "ready",
          error: null,
          candidates: [candidate],
          rejectedCandidates: [],
          selectedComparison: null,
        },
      ],
    }),
  );
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard(observedName);
  expect(await screen.findByText(/Possible duplicate:/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Compare" }));
  // An OCR-read identifier ranks a candidate but never proves it.
  expect(screen.getByText("Identifier match")).toBeVisible();
  expect(screen.getByText("Titles conflict — check evidence")).toBeVisible();
  await userEvent.click(screen.getByText("Original comparison text"));
  // The disclosure fades in, so visibility settles a frame after it opens.
  await waitFor(() =>
    expect(screen.getByText(`Photo: ${observedName}`)).toBeVisible(),
  );
  expect(
    screen.getByText("Product: Synthetic work boots size 9"),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Choose Product" })).toBeEnabled();
});

it("shows a proven pre-bound Product, refreshes candidates on demand, and restores the observed draft", async () => {
  const productId = productShortcode.parse("PRD-4K7M");
  const gtin14 = "00036000291452";
  const observedIdentity = {
    name: "Synthetic ridge tee",
    model: "RT-200",
    color: "Navy",
    size: "M",
    notes: "Synthetic hangtag",
    externalIds: [
      { source: "gtin" as const, kind: "gtin_14" as const, externalId: gtin14 },
    ],
  };
  let proposal: PhotoGroupProposal = {
    ...proposedSweater,
    origin: "coordinator",
    product: {
      kind: "existing",
      existing: { id: productId, name: "Synthetic ridge tee", coverUrl: null },
    },
    review: {
      observedName: "Synthetic ridge tee",
      stockIntent: "evidence",
      unresolvedReason: null,
      observedIdentity,
      provenMatch: {
        productId,
        basis: "gtin",
        matchedAt: "2026-09-20T16:00:00.000Z",
        matchedIdentifier: `gtin_14:${gtin14}`,
      },
    },
  };
  presentProposal(proposal);
  const current = mock(photoProductEvidence, {
    overrides: {
      id: productId,
      name: "Synthetic ridge tee",
      model: "RT-200",
      notes: null,
      category: null,
      identifiers: [gtin14],
      externalIds: [],
      ownPhotos: [],
      purchaseLines: [],
      purchaseLineCount: 0,
      inventoryEntries: [],
    },
  });
  harness.queryClient.setQueryData(
    photoImport.productEvidence.queryKey({ runId: RUN_ID, productId }),
    current,
  );
  const provenCandidate = mock(photoProductCandidate, {
    overrides: {
      id: productShortcode.parse("PRD-4K7P"),
      name: "Synthetic ridge tee navy",
      duplicateStrength: "strong",
      proofTier: "proven",
      provenBasis: "brand_model_color_size",
      coverUrl: null,
      match: {
        source: "catalog_name",
        sharedNameTerms: ["boots"],
        brandMatches: true,
        matchedIdentifiers: [],
      },
    },
  });
  let candidateReads = 0;
  let saved: PhotoGroupProposal["product"] | undefined;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch") {
      candidateReads++;
      return {
        ok: true,
        data: photoRunCandidatesResponse.parse({
          groups: [
            {
              groupKey: proposal.groupKey,
              status: "ready",
              error: null,
              candidates: [provenCandidate],
              rejectedCandidates: [],
              selectedComparison: null,
            },
          ],
        }),
      };
    }
    if (operation === "photoImport.productEvidence")
      return { ok: true, data: current };
    if (operation !== "photoImport.saveGroups")
      throw new Error(`Unexpected operation ${operation}`);
    const group =
      photoImportContract.ops.saveGroups.input.parse(input).groups[0];
    if (!group || group.product.kind !== "create")
      throw new Error("Expected a new-Product draft");
    saved = group.product;
    proposal = { ...proposal, product: group.product, review: group.review };
    return {
      ok: true,
      data: reviewPhotoGroupsOutput.parse({
        ...review.review,
        proposals: [proposal],
        results: [],
        frozenGroupKeys: [],
      }),
    };
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Synthetic ridge tee");
  expect(await screen.findByText("Proven · Barcode (GTIN)")).toBeVisible();
  await waitFor(() => expect(candidateReads).toBeGreaterThan(0));
  const reads = candidateReads;
  await userEvent.click(screen.getByText("Choose a different Product"));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(candidateReads).toBe(reads + 1));
  expect(
    screen.getByText("Proven · Brand + Model + Color + Size"),
  ).toBeVisible();
  await userEvent.click(
    within(screen.getByRole("group", { name: "Product choice" })).getByRole(
      "button",
      { name: "New" },
    ),
  );
  await waitFor(() =>
    expect(saved).toEqual({ kind: "create", create: observedIdentity }),
  );
});

// Dirty input must survive a background saved snapshot; approval's blur barrier
// must submit that input before reading the revision used for approval.
// A successful sibling save must not acknowledge a rejected field draft.
it("offers counted stock for an already-stocked singleton", async () => {
  const productId = productShortcode.parse("PRD-4K7M");
  const proposal: PhotoGroupProposal = {
    ...proposedSweater,
    product: {
      kind: "existing",
      existing: { id: productId, name: "Synthetic sweater", coverUrl: null },
    },
    review: {
      observedName: "Synthetic sweater",
      stockIntent: "receive",
      unresolvedReason: null,
    },
  };
  presentProposal(proposal);
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation === "photoImport.productEvidence")
      return {
        ok: true,
        data: mock(photoProductEvidence, {
          overrides: { id: productId, stockReceiptAllowed: false },
        }),
      };
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    throw new Error(`Unexpected operation ${operation}`);
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Synthetic sweater");

  expect(
    await screen.findByRole("button", {
      name: "Already counted · attach photos",
    }),
  ).toBeVisible();
  expect(screen.queryByText("Receive into")).toBeNull();
  await userEvent.click(
    screen.getByRole("combobox", { name: "stock decision" }),
  );
  expect(
    screen.getByRole("option", { name: /Yes, add to inventory/ }),
  ).toHaveAttribute("aria-disabled", "true");
});

it("keeps a dirty field through refresh and saves it before approval", async () => {
  const proposal: PhotoGroupProposal = {
    ...proposedSweater,
    steps: [
      {
        key: "identity",
        label: "Identity",
        status: "needs_input",
        summary: null,
        action: "create",
        blockedReason: null,
      },
    ],
  };
  presentProposal(proposal);
  let savedName: string | undefined;
  let savedNotes: string | null | undefined;
  let rejectName = true;
  let submittedRevision: string | undefined;
  const savedRevision = "2026-09-20T16:06:00.000Z";
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation === "photoImport.saveGroups") {
      const body = photoImportContract.ops.saveGroups.input.parse(input);
      const group = body.groups[0];
      if (group?.product.kind === "create") {
        if (rejectName && group.product.create.name === "Unsaved sweater name")
          throw new Error("Synthetic name save rejected");
        savedName = group.product.create.name;
        savedNotes = group.product.create.notes;
      }
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [
            {
              ...proposal,
              product: {
                kind: "create",
                create: { name: savedName, notes: savedNotes },
              },
              updatedAt: savedRevision,
            },
          ],
          results: [],
          frozenGroupKeys: [],
        }),
      };
    }
    if (operation === "photoImport.approveGroups") {
      submittedRevision =
        photoImportContract.ops.approveGroups.input.parse(input)
          .expectedRevisions?.[0]?.updatedAt;
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [{ ...committedSweater, updatedAt: savedRevision }],
          results: [{ groupKey: proposal.groupKey, outcome: "committed" }],
          frozenGroupKeys: [],
        }),
      };
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard();
  const name = await screen.findByRole("textbox", { name: "New product name" });
  await userEvent.clear(name);
  await userEvent.type(name, "Unsaved sweater name");
  presentProposal({
    ...proposal,
    product: { kind: "create", create: { name: "Refreshed saved name" } },
  });
  await waitFor(() => expect(name).toHaveValue("Unsaved sweater name"));
  const approve = screen.getByRole("button", { name: /Create product and/ });
  await userEvent.click(approve);
  await screen.findByText(
    /Changes were not saved:.*Synthetic name save rejected/,
  );
  expect(submittedRevision).toBeUndefined();

  await userEvent.click(screen.getByText("More details", { exact: true }));
  const notes = screen.getByRole("textbox", { name: "Product notes" });
  await userEvent.type(notes, "Label confirmed: medium");
  await userEvent.click(name);
  await waitFor(() => expect(savedNotes).toBe("Label confirmed: medium"));
  // A valid sibling save cannot acknowledge the rejected name draft.
  await userEvent.click(approve);
  await waitFor(() => expect(name).toHaveFocus());
  expect(name).toHaveValue("Unsaved sweater name");
  expect(submittedRevision).toBeUndefined();

  rejectName = false;
  await userEvent.click(approve);
  await userEvent.click(
    screen.getByRole("button", { name: /^All items\s+\d+$/ }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText("Products from this import")).toBeVisible(),
  );
  expect(savedName).toBe("Unsaved sweater name");
  expect(submittedRevision).toBe(savedRevision);
});

it("recovers an applied receipt on a completed Run with an unsettled proposal", async () => {
  const proposal = { ...proposedSweater, blockedReason: "Run is completed" };
  const snapshot: PhotoRunReview = {
    ...review,
    review: { ...review.review, proposals: [proposal] },
  };
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    snapshot,
  );
  let recovered = false;
  let submittedRevisions: unknown;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation === "photoImport.review")
      return {
        ok: true,
        data: recovered
          ? {
              ...snapshot,
              review: { ...snapshot.review, proposals: [committedSweater] },
            }
          : snapshot,
      };
    if (operation === "photoImport.approveGroups") {
      const body = photoImportContract.ops.approveGroups.input.parse(input);
      submittedRevisions = body.expectedRevisions;
      recovered = true;
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [committedSweater],
          results: [{ groupKey: proposal.groupKey, outcome: "replayed" }],
          frozenGroupKeys: [],
        }),
      };
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard();
  await userEvent.click(
    await screen.findByRole("button", { name: "Recover applied result" }),
  );
  await waitFor(() => expect(recovered).toBe(true));
  expect(submittedRevisions).toEqual([
    { groupKey: proposal.groupKey, updatedAt: proposal.updatedAt },
  ]);
});

it("retains per-image retry errors and refreshes successful siblings", async () => {
  const failedIds = [
    imageShortcode.parse("IMG-4K7M"),
    imageShortcode.parse("IMG-4K7N"),
  ];
  const failedReview: PhotoRunReview = {
    ...review,
    lifecycle: {
      ...review.lifecycle,
      phase: "needs_attention",
      failedImageIds: failedIds,
    },
    images: review.images
      .filter((image) => failedIds.includes(image.id))
      .map((image) => ({
        ...image,
        targetState: "pending",
        describe: "failed",
        describeReason: "Synthetic description failure",
      })),
  };
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    failedReview,
  );
  const retried: string[] = [];
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "imageProcessing.retry") {
      const { id } = retryImageProcessingInput.parse(input);
      retried.push(id);
      if (id === failedIds[1]) throw new Error("Synthetic retry unavailable");
      return { ok: true, data: { retried: 1, submissionId: null } };
    }
    if (operation === "photoImport.review")
      return {
        ok: true,
        data: {
          ...failedReview,
          lifecycle: {
            ...failedReview.lifecycle,
            failedImageIds: retried.length ? [failedIds[1]] : failedIds,
          },
          images: failedReview.images.map((image) =>
            retried.length && image.id === failedIds[0]
              ? { ...image, describe: "leased" }
              : image,
          ),
        },
      };
    throw new Error(`Unexpected operation ${operation}`);
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await userEvent.click(
    await screen.findByRole("button", { name: "Retry failed descriptions" }),
  );
  expect(
    await screen.findByText(/IMG-4K7N: Synthetic retry unavailable/),
  ).toBeVisible();
  expect(
    await screen.findByText(
      "1 photos need a description retry. Successful photos are retained.",
    ),
  ).toBeVisible();
  // Retries run concurrently; each failed image is retried exactly once.
  expect([...retried].sort()).toEqual([...failedIds].sort());
});

it("reviews evidence-matched brands in the workbench without replacing explicit or rejected choices", async () => {
  await page.viewport(1440, 900);
  const brandId = vendorShortcode.parse("VEN-4K7M");
  const evidence = [
    {
      name: "Fixture Apparel",
      imageIds: [imageShortcode.parse("IMG-4K7M")],
      matches: [{ id: brandId, name: "Fixture Apparel" }],
    },
  ];
  let rows: PhotoGroupProposal[] = [
    {
      ...proposedSweater,
      groupKey: "first-shirt",
      origin: "coordinator",
      product: { kind: "create", create: { name: "First fixture shirt" } },
      brandEvidence: evidence,
    },
    {
      ...proposedSweater,
      groupKey: "second-shirt",
      origin: "coordinator",
      product: { kind: "create", create: { name: "Second fixture shirt" } },
      brandEvidence: evidence,
    },
    {
      ...proposedSweater,
      groupKey: "chosen-shirt",
      product: {
        kind: "create",
        create: {
          name: "Explicit fixture shirt",
          brandId: vendorShortcode.parse("VEN-7M4K"),
        },
      },
      brandEvidence: evidence,
    },
    {
      ...proposedSweater,
      groupKey: "rejected-shirt",
      product: { kind: "create", create: { name: "Rejected fixture shirt" } },
      brandEvidence: evidence,
      review: {
        observedName: "Rejected fixture shirt",
        stockIntent: "evidence",
        unresolvedReason: null,
        rejectedBrandNames: ["Fixture Apparel"],
      },
    },
    {
      ...proposedSweater,
      groupKey: "member-empty",
      origin: "member",
      product: {
        kind: "create",
        create: { name: "Member cleared brand", brandId: null },
      },
      brandEvidence: evidence,
    },
  ];
  const publish = () =>
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      {
        ...review,
        review: { ...review.review, proposals: rows },
        images: review.images.map((image) => ({
          ...image,
          targetState: "pending",
          describe: "ready",
        })),
      } satisfies PhotoRunReview,
    );
  publish();
  let savedKeys: string[] = [];
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation !== "photoImport.saveGroups")
      throw new Error(`Unexpected operation ${operation}`);
    const body = photoImportContract.ops.saveGroups.input.parse(input);
    savedKeys = body.groups.map((group) => group.groupKey);
    rows = rows.map((row) => {
      const group = body.groups.find((item) => item.groupKey === row.groupKey);
      return group?.product.kind === "create"
        ? { ...row, product: group.product }
        : row;
    });
    return {
      ok: true,
      data: reviewPhotoGroupsOutput.parse({
        ...review.review,
        proposals: rows,
        results: [],
        frozenGroupKeys: [],
      }),
    };
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("First fixture shirt");
  const list = await screen.findByRole("navigation", {
    name: "Items to review",
  });
  expect(screen.getByRole("textbox", { name: "New product name" })).toHaveValue(
    "First fixture shirt",
  );
  expect(screen.getByRole("combobox", { name: "Brand" })).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Read from 1 photo" }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole("region", { name: "Photo evidence" }),
    ).toBeVisible(),
  );
  await userEvent.click(
    screen.getByText("Use Fixture Apparel for 2 matching items", {
      exact: true,
    }),
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Update 2 proposals" }),
  );
  await waitFor(() =>
    expect(savedKeys).toEqual(["first-shirt", "second-shirt"]),
  );
  await userEvent.click(
    within(list).getByRole("button", { name: /Second fixture shirt/ }),
  );
  expect(screen.getByRole("textbox", { name: "New product name" })).toHaveValue(
    "Second fixture shirt",
  );
  await page.viewport(402, 874);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(402);
});

it.each(["create", "existing"] as const)(
  "reviews, rejects and manually replaces a new brand on a %s Product draft",
  async (kind) => {
    const productId = productShortcode.parse("PRD-4K7M");
    let proposal: PhotoGroupProposal = {
      ...proposedSweater,
      product:
        kind === "create"
          ? { kind: "create", create: { name: "Fixture shirt" } }
          : {
              kind: "existing",
              existing: {
                id: productId,
                name: "Fixture shirt",
                coverUrl: null,
              },
            },
      review: {
        observedName: "Fixture shirt",
        stockIntent: "evidence",
        unresolvedReason: null,
      },
      brandEvidence: [
        {
          name: "Fixture New Label",
          imageIds: [imageShortcode.parse("IMG-4K7M")],
          matches: [],
        },
      ],
    };
    const publish = () => presentProposal(proposal);
    publish();
    const current = mock(photoProductEvidence, {
      overrides: {
        id: productId,
        name: "Fixture shirt",
        fields: {
          brandId: {
            current: {
              assignment: { kind: "inherit" },
              controls: {
                kind: "editable",
                canSetNone: false,
                canConfirm: false,
                reset: { kind: "unavailable" },
              },
            },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "empty", reason: "unset" },
                provenance: null,
              },
            },
          },
          brandName: {
            current: {
              assignment: null,
              controls: { kind: "readonly", reason: "computed" },
            },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "empty", reason: "unset" },
                provenance: null,
              },
            },
          },
          tags: {
            current: {
              assignment: {
                kind: "value",
                value: [],
                ownership: { kind: "record" },
              },
              controls: {
                kind: "editable",
                canSetNone: false,
                canConfirm: false,
                reset: { kind: "unavailable" },
              },
            },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: [] },
                provenance: { kind: "own", ownership: { kind: "record" } },
              },
            },
          },
        },
        model: null,
        notes: null,
        category: null,
        identifiers: [],
        externalIds: [],
        ownPhotos: [],
        purchaseLines: [],
        purchaseLineCount: 0,
        inventoryEntries: [],
      },
    });
    if (kind === "existing")
      harness.queryClient.setQueryData(
        photoImport.productEvidence.queryKey({ runId: RUN_ID, productId }),
        current,
      );
    restoreDispatch = overrideOperationDispatch(async (operation, input) => {
      if (operation === "photoImport.candidatesBatch")
        return { ok: true, data: { groups: [] } };
      if (operation === "photoImport.productEvidence")
        return { ok: true, data: current };
      if (operation !== "photoImport.saveGroups")
        throw new Error(`Unexpected operation ${operation}`);
      const body = photoImportContract.ops.saveGroups.input.parse(input);
      const group = body.groups[0];
      if (!group) throw new Error("Missing saved proposal");
      proposal = {
        ...proposal,
        review: group.review,
        product:
          group.product.kind === "create" ? group.product : proposal.product,
      };
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [proposal],
          results: [],
          frozenGroupKeys: [],
        }),
      };
    });
    render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
    await openCard("Fixture shirt");
    await userEvent.click(
      await screen.findByRole("button", { name: "Propose new brand" }),
    );
    await screen.findByText("On approval: create brand “Fixture New Label”");
    await userEvent.click(
      screen.getByRole("button", { name: "Reject brand proposal" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Propose new brand" }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(proposal.review?.rejectedBrandNames).toEqual([
        "Fixture New Label",
      ]),
    );
    // The proposed brand already opened Product changes.
    if (kind === "existing")
      await userEvent.click(
        screen.getByRole("checkbox", { name: "Change brand" }),
      );
    await userEvent.click(
      await screen.findByText("Brand not listed?", { exact: true }),
    );
    const name = screen.getByRole("textbox", { name: "New brand name" });
    await userEvent.type(name, "Fixture Corrected Label");
    await userEvent.tab();
    await waitFor(() => {
      const selection =
        proposal.product.kind === "create"
          ? proposal.product.create
          : proposal.review?.productChanges;
      expect(selection?.brandCreate).toEqual({
        name: "Fixture Corrected Label",
      });
    });
    publish();
    await waitFor(() => expect(name).toHaveValue("Fixture Corrected Label"));
  },
);

it("retains failed batch selection and its diagnostic while successful items become applied", async () => {
  const first: PhotoGroupProposal = {
    ...proposedSweater,
    groupKey: "ready-shirt",
    product: { kind: "create", create: { name: "Ready fixture shirt" } },
  };
  const second: PhotoGroupProposal = {
    ...proposedSweater,
    groupKey: "retry-shirt",
    product: { kind: "create", create: { name: "Retry fixture shirt" } },
  };
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      review: { ...review.review, proposals: [first, second] },
      images: review.images.map((image) => ({
        ...image,
        targetState: "pending",
        describe: "ready",
      })),
    } satisfies PhotoRunReview,
  );
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation !== "photoImport.approveGroups")
      throw new Error(`Unexpected operation ${operation}`);
    return {
      ok: true,
      data: reviewPhotoGroupsOutput.parse({
        ...review.review,
        proposals: [
          {
            ...first,
            state: "committed",
            committedProduct: {
              id: productShortcode.parse("PRD-4K7M"),
              name: "Ready fixture shirt",
              coverUrl: null,
            },
          },
          { ...second, lastError: "Synthetic approval failure" },
        ],
        results: [
          { groupKey: first.groupKey, outcome: "committed" },
          {
            groupKey: second.groupKey,
            outcome: "failed",
            error: "Synthetic approval failure",
          },
        ],
        frozenGroupKeys: [],
      }),
    };
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await userEvent.click(
    await screen.findByRole("button", { name: "Select all ready items" }),
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Approve 2 selected items" }),
  );
  await screen.findByRole("button", { name: "Approve 1 selected item" });
  expect(
    screen.queryByRole("checkbox", {
      name: /Select Ready fixture shirt/,
    }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("checkbox", { name: /Select Retry fixture shirt/ }),
  ).toBeChecked();
  await openCard("Retry fixture shirt");
  expect(
    await screen.findByText(
      "Last approval failed: Synthetic approval failure",
      { selector: ":not([hidden])" },
    ),
  ).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: /^All items\s+\d+$/ }),
  );
  await userEvent.click(screen.getByRole("button", { name: "All items" }));
  expect(
    screen.getByRole("button", { name: "Ready fixture shirt" }),
  ).toBeVisible();
});

it("continues only deferred approvals and resumes an interrupted response at the original revision", async () => {
  const [first, conflict, deferred, unrelated] = [
    "first",
    "conflict",
    "deferred",
    "unrelated",
  ].map((groupKey): PhotoGroupProposal => ({
    ...proposedSweater,
    groupKey,
    product: {
      kind: "create",
      create: { name: `Synthetic ${groupKey} sweater` },
    },
  })) as [
    PhotoGroupProposal,
    PhotoGroupProposal,
    PhotoGroupProposal,
    PhotoGroupProposal,
  ];
  const candidates = [first, conflict, deferred, unrelated];
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      review: { ...review.review, proposals: candidates },
      images: review.images.map((image) => ({
        ...image,
        targetState: "pending",
        describe: "ready",
      })),
    } satisfies PhotoRunReview,
  );
  const committed: PhotoGroupProposal = {
    ...first,
    state: "committed",
    committedProduct: {
      id: productShortcode.parse("PRD-4K7M"),
      name: "Synthetic first sweater",
      coverUrl: null,
    },
  };
  const collision = {
    ...conflict,
    conflict: [committed.committedProduct!],
  };
  const latest = {
    ...deferred,
    updatedAt: "2026-12-01T12:00:00.000Z",
  };
  const calls: ReturnType<
    typeof photoImportContract.ops.approveGroups.input.parse
  >[] = [];
  const nextResponse = Promise.withResolvers<void>();
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation !== "photoImport.approveGroups")
      throw new Error(`Unexpected operation ${operation}`);
    calls.push(photoImportContract.ops.approveGroups.input.parse(input));
    if (calls.length === 2) await nextResponse.promise;
    if (calls.length === 3) throw new Error("Synthetic connection interrupted");
    return {
      ok: true,
      data: reviewPhotoGroupsOutput.parse({
        ...review.review,
        proposals: [committed, collision, latest, unrelated],
        results:
          calls.length === 1
            ? [
                { groupKey: first.groupKey, outcome: "committed" },
                { groupKey: conflict.groupKey, outcome: "conflict" },
                { groupKey: deferred.groupKey, outcome: "deferred" },
              ]
            : [
                {
                  groupKey: deferred.groupKey,
                  outcome: calls.length === 2 ? "deferred" : "stale",
                  error: "Review the changed draft.",
                },
              ],
        frozenGroupKeys: [],
      }),
    };
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  for (const name of ["first", "conflict", "deferred"])
    await userEvent.click(
      await screen.findByRole("checkbox", {
        name: `Select Synthetic ${name} sweater for batch approval`,
      }),
    );
  await userEvent.click(
    screen.getByRole("button", { name: "Approve 3 selected items" }),
  );
  await screen.findByText("1 of 3 approved · 1 needs review · 1 remaining");
  nextResponse.resolve();
  await userEvent.click(
    await screen.findByRole("button", { name: "Resume approval" }),
  );
  await screen.findByText(/Synthetic connection interrupted/);
  await userEvent.click(
    await screen.findByRole("button", { name: "Resume approval" }),
  );
  await screen.findByText("1 of 3 approved · 2 need review");
  expect(calls.map(({ groupKeys }) => groupKeys)).toEqual([
    [first.groupKey, conflict.groupKey, deferred.groupKey],
    [deferred.groupKey],
    [deferred.groupKey],
    [deferred.groupKey],
  ]);
  for (const call of calls.slice(1)) {
    expect(call.expectedRevisions).toEqual([
      { groupKey: deferred.groupKey, updatedAt: deferred.updatedAt },
    ]);
  }
  await userEvent.click(screen.getByText("See items that need review"));
  await waitFor(() => {
    expect(screen.getByText(/Review the matching Product/)).toBeVisible();
    expect(screen.getByText(/Review the changed draft/)).toBeVisible();
  });
});

it("keeps long questions off narrow cards and advances through issues in order", async () => {
  const blockedReason =
    "Compare the similar jackets before counting another copy.";
  const proposals = Array.from(
    { length: 9 },
    (_, index): PhotoGroupProposal => ({
      ...proposedSweater,
      groupKey: `jacket-${index}`,
      blockedReason,
      product: { kind: "create", create: { name: `Jacket ${index}` } },
    }),
  );
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      lifecycle: { ...review.lifecycle, phase: "ready_for_review" },
      review: { ...review.review, runStatus: "running", proposals },
      images: review.images.map((image) => ({
        ...image,
        targetState: "pending",
        describe: "ready",
      })),
    } satisfies PhotoRunReview,
  );
  answerOperations({ groups: [] });
  await page.viewport(375, 812);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  const card = await screen.findByRole("button", { name: "Jacket 3" });
  expect(card).toHaveAccessibleDescription(blockedReason);
  for (const badge of screen.getAllByText("Check count")) {
    expect(badge.scrollWidth).toBeLessThanOrEqual(badge.clientWidth);
  }
  await userEvent.click(card);
  const nav = await screen.findByRole("navigation", {
    name: "Items to review",
  });
  expect(within(nav).getAllByRole("button")).toHaveLength(5);
  await userEvent.click(screen.getByRole("button", { name: "Next issue" }));
  expect(within(nav).getByRole("button", { name: /Jacket 4/ })).toHaveAttribute(
    "aria-current",
    "true",
  );
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
});

it("renders Needs attention first then Ready to approve on the Shelf on desktop and phone, preserving selection across detail and back", async () => {
  const blocked: PhotoGroupProposal = {
    ...proposedSweater,
    groupKey: "gingham",
    sizeConflict: "Label shows M, saved size is L",
    blockedReason: "Label shows M, saved size is L",
    product: {
      kind: "create",
      create: { name: "Gingham shirt", color: "Blue", size: "M" },
    },
  };
  const readyA: PhotoGroupProposal = {
    ...proposedSweater,
    groupKey: "flannel",
    product: {
      kind: "create",
      create: { name: "Flannel shirt", color: "Red", size: "M" },
    },
  };
  const nonApparel: PhotoGroupProposal = {
    ...proposedSweater,
    groupKey: "kettle",
    product: {
      kind: "create",
      create: { name: "Pour-over kettle", model: "EKG-600" },
    },
  };
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      lifecycle: { ...review.lifecycle, phase: "ready_for_review" },
      review: {
        ...review.review,
        runStatus: "running",
        proposals: [readyA, blocked, nonApparel],
      },
      images: review.images.map((image) => ({
        ...image,
        targetState: "pending",
        describe: "ready",
      })),
    } satisfies PhotoRunReview,
  );
  answerOperations({ groups: [] });

  await page.viewport(1240, 900);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });

  expect(
    await screen.findByText("Owner: Fixture household member"),
  ).toBeVisible();

  const attentionSection = screen.getByRole("region", {
    name: "Needs attention",
  });
  const readySection = screen.getByRole("region", {
    name: "Ready to approve",
  });
  expect(
    Boolean(
      attentionSection.compareDocumentPosition(readySection) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBe(true);

  expect(
    within(attentionSection).getByRole("button", { name: "Gingham shirt" }),
  ).toBeVisible();
  expect(within(attentionSection).getByText("Size mismatch")).toBeVisible();
  expect(
    within(attentionSection).queryByRole("checkbox"),
  ).not.toBeInTheDocument();

  expect(within(readySection).getByText("Red · M")).toBeVisible();
  expect(within(readySection).getByText("EKG-600")).toBeVisible();

  const flannelCheck = within(readySection).getByRole("checkbox", {
    name: "Select Flannel shirt for batch approval",
  });
  await userEvent.click(flannelCheck);
  expect(flannelCheck).toBeChecked();

  await openCard("Gingham shirt");
  expect(
    await screen.findByText(/Size conflict: Label shows M, saved size is L/),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "All items" }));
  expect(flannelCheck).toBeChecked();

  await page.viewport(375, 812);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
});

it("edits structured apparel fields including careInstructions on new and existing products and settles sizeConflict via resolveConcern", async () => {
  let savedCare: string | null | undefined;
  let savedRevisions: unknown;
  let resolvedPayload: unknown;
  let proposal: PhotoGroupProposal = {
    ...proposedSweater,
    groupKey: "linen-shirt",
    sizeConflict: "Label prints M, draft saves L",
    blockedReason: "Label prints M, draft saves L",
    product: {
      kind: "create",
      create: {
        name: "Linen shirt",
        color: "Navy",
        size: "L",
        materialComposition: "55% linen, 45% cotton",
      },
    },
  };
  presentProposal(proposal);
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation === "photoImport.saveGroups") {
      const body = photoImportContract.ops.saveGroups.input.parse(input);
      savedRevisions = body.expectedRevisions;
      const group = body.groups[0];
      if (group?.product.kind === "create") {
        savedCare = group.product.create.careInstructions;
        proposal = { ...proposal, product: group.product };
      }
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [proposal],
          results: [],
          frozenGroupKeys: [],
        }),
      };
    }
    if (operation === "photoImport.resolveConcern") {
      resolvedPayload = input;
      proposal = { ...proposal, sizeConflict: null, blockedReason: null };
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [proposal],
          results: [],
          frozenGroupKeys: [],
        }),
      };
    }
    throw new Error(`Unexpected operation ${operation}`);
  });

  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Linen shirt");

  const careInput = await screen.findByRole("textbox", {
    name: "Care instructions",
  });
  await userEvent.type(careInput, "Machine wash cold, line dry");
  await userEvent.tab();

  await waitFor(() => expect(savedCare).toBe("Machine wash cold, line dry"));
  expect(savedRevisions).toEqual([
    { groupKey: "linen-shirt", updatedAt: proposal.updatedAt },
  ]);

  const reply = screen.getByRole("textbox", { name: "Reply (optional)" });
  await userEvent.type(reply, "Confirmed garment is L");
  await userEvent.click(screen.getByRole("button", { name: "Resolved" }));

  await waitFor(() =>
    expect(resolvedPayload).toMatchObject({
      runId: RUN_ID,
      groupKey: "linen-shirt",
      reply: "Confirmed garment is L",
      expectedRevision: proposal.updatedAt,
    }),
  );
  await waitFor(() =>
    expect(screen.queryByText(/Size conflict:/)).not.toBeInTheDocument(),
  );
});

it("confirms regrouping with paired before/after summary, asks extra views vs additional copies on merge, sets aside a loose label, and pauses bulk approval only while grouping", async () => {
  const closet = locationShortcode.parse("LOC-4K7M");
  const imgA = imageShortcode.parse("IMG-4K7M");
  const imgLabel = imageShortcode.parse("IMG-4K7N");
  const imgB = imageShortcode.parse("IMG-4K7P");
  let rows: PhotoGroupProposal[] = [
    {
      ...proposedSweater,
      groupKey: "shirt-a",
      updatedAt: "2026-09-20T16:01:00.000Z",
      images: [
        { id: imgA, purpose: "item" },
        { id: imgLabel, purpose: "label" },
      ],
      product: {
        kind: "create",
        create: {
          name: "Black shirt A",
          size: "M",
          careInstructions: "Wash cold",
        },
      },
      inventory: {
        locationId: closet,
        locationName: "Closet",
        quantity: 1,
        mode: "create",
      },
      review: {
        observedName: "Black shirt A",
        unresolvedReason: null,
        stockIntent: "receive",
      },
    },
    {
      ...proposedSweater,
      groupKey: "shirt-b",
      updatedAt: "2026-09-20T16:02:00.000Z",
      images: [{ id: imgB, purpose: "item" }],
      product: { kind: "create", create: { name: "Black shirt B" } },
      inventory: {
        locationId: closet,
        locationName: "Closet",
        quantity: 1,
        mode: "create",
      },
      review: {
        observedName: "Black shirt B",
        unresolvedReason: null,
        stockIntent: "receive",
      },
    },
  ];
  let unassigned: typeof review.review.unassignedImageIds = [];
  const saveCalls: Array<{
    groups: unknown[];
    removeGroupKeys?: string[];
    expectedRevisions?: unknown;
  }> = [];

  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      lifecycle: { ...review.lifecycle, phase: "grouping" },
      review: {
        ...review.review,
        runStatus: "running",
        proposals: rows,
        unassignedImageIds: unassigned,
      },
      images: [
        photo("IMG-4K7M", 1, "pending", { description: "Black shirt A" }),
        photo("IMG-4K7N", 2, "pending", {
          recognizedText: "55% linen\nSize M",
        }),
        photo("IMG-4K7P", 3, "pending", { description: "Black shirt B" }),
      ].map((entry) => ({ ...entry, describe: "ready" })),
    } satisfies PhotoRunReview,
  );
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation !== "photoImport.saveGroups")
      throw new Error(`Unexpected operation ${operation}`);
    const body = photoImportContract.ops.saveGroups.input.parse(input);
    saveCalls.push({
      groups: body.groups,
      removeGroupKeys: body.removeGroupKeys,
      expectedRevisions: body.expectedRevisions,
    });
    const removed = new Set(body.removeGroupKeys ?? []);
    const byKey = new Map(body.groups.map((g) => [g.groupKey, g]));
    rows = rows
      .filter((row) => !removed.has(row.groupKey))
      .map((row) => {
        const updated = byKey.get(row.groupKey);
        if (!updated) return row;
        return {
          ...row,
          images: updated.images,
          skip: updated.skip ?? [],
          inventory: updated.inventory
            ? {
                locationId: updated.inventory.locationId,
                locationName: "Closet",
                quantity: updated.inventory.quantity,
                mode: updated.inventory.mode,
                existingEntryId: updated.inventory.existingEntryId,
                anotherCopy: updated.inventory.anotherCopy,
              }
            : null,
        };
      });
    const assigned = new Set(rows.flatMap((r) => r.images.map((i) => i.id)));
    unassigned = [imgA, imgLabel, imgB].filter((id) => !assigned.has(id));
    return {
      ok: true,
      data: reviewPhotoGroupsOutput.parse({
        ...review.review,
        proposals: rows,
        unassignedImageIds: unassigned,
        results: [],
        frozenGroupKeys: [],
      }),
    };
  });

  render(<PhotoImportRunView run={{ ...run, status: "running" }} />, {
    wrapper: harness.wrapper,
  });

  // Bulk approval is disabled while grouping.
  expect(
    await screen.findByText(/Bulk approval waits until grouping finishes/),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Approve 2 ready items" }),
  ).toBeDisabled();

  // Finish grouping so bulk approval unlocks, then set aside the loose label.
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    (old: PhotoRunReview | undefined) =>
      old
        ? { ...old, lifecycle: { ...old.lifecycle, phase: "ready_for_review" } }
        : old,
  );
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Approve 2 ready items" }),
    ).toBeEnabled(),
  );

  await openCard("Black shirt A");
  await userEvent.click(
    screen.getByRole("button", { name: "Photo IMG-4K7N actions" }),
  );
  await userEvent.click(
    screen.getByRole("menuitem", { name: "Set aside for later" }),
  );

  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getAllByText(/Fields to recheck:/)).toHaveLength(2);
  expect(within(dialog).getByText(/Size: M/)).toBeVisible();
  expect(within(dialog).getByText(/Care: Wash cold/)).toBeVisible();
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Set aside for later" }),
  );

  await waitFor(() => expect(unassigned).toEqual([imgLabel]));
  expect(saveCalls[0]?.expectedRevisions).toEqual([
    { groupKey: "shirt-a", updatedAt: "2026-09-20T16:01:00.000Z" },
  ]);

  // A label set aside after grouping warns without holding back ready items.
  await userEvent.click(
    await screen.findByRole("button", { name: "All items" }),
  );
  expect(await screen.findByText(/1 photo is not in a group/)).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Approve 2 ready items" }),
  ).toBeEnabled();
  await openCard("Black shirt A");
  expect(
    screen.getByRole("button", { name: /Create product and add 1/ }),
  ).toBeEnabled();

  // Merge Shirt A into Shirt B: requires explicit extra views vs additional copies.
  await userEvent.click(
    screen.getByRole("button", { name: "Combine photo groups…" }),
  );
  await userEvent.click(
    screen.getByRole("menuitem", { name: "Black shirt B" }),
  );
  const mergeDialog = await screen.findByRole("alertdialog");
  const confirmMerge = within(mergeDialog).getByRole("button", {
    name: "Confirm merge",
  });
  expect(confirmMerge).toBeDisabled();
  await userEvent.click(
    within(mergeDialog).getByRole("radio", { name: /Additional copies/ }),
  );
  expect(confirmMerge).toBeEnabled();
  await userEvent.click(confirmMerge);

  await waitFor(() => expect(saveCalls).toHaveLength(2));
  expect(saveCalls[1]?.removeGroupKeys).toEqual(["shirt-a"]);
  expect(saveCalls[1]?.expectedRevisions).toEqual([
    { groupKey: "shirt-b", updatedAt: "2026-09-20T16:02:00.000Z" },
    { groupKey: "shirt-a", updatedAt: "2026-09-20T16:01:00.000Z" },
  ]);
  expect(rows[0]?.inventory?.quantity).toBe(2);
});

it.each(["legacy", "structured"])(
  "preserves unsaved input after a %s save conflict",
  async (mode) => {
    const original: PhotoGroupProposal = {
      ...proposedSweater,
      groupKey: "stale-shirt",
      updatedAt: "2026-09-20T16:01:00.000Z",
      product: { kind: "create", create: { name: "Original shirt" } },
    };
    const refreshed: PhotoGroupProposal = {
      ...original,
      updatedAt: "2026-09-20T16:05:00.000Z",
      product: { kind: "create", create: { name: "Updated elsewhere" } },
    };
    presentProposal(original);
    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "photoImport.candidatesBatch")
        return { ok: true, data: { groups: [] } };
      if (operation === "photoImport.saveGroups") {
        if (mode === "legacy")
          throw new Error("Photo group review changed; reload before saving");
        return {
          ok: true,
          data: reviewPhotoGroupsOutput.parse({
            ...review.review,
            proposals: [refreshed],
            results: [],
            frozenGroupKeys: [],
            saveConflicts: [
              {
                groupKey: original.groupKey,
                outcome: "stale",
                expectedRevision: original.updatedAt,
                currentRevision: refreshed.updatedAt,
              },
            ],
          }),
        };
      }
      if (operation === "photoImport.review")
        return {
          ok: true,
          data: {
            ...review,
            review: { ...review.review, proposals: [refreshed] },
            images: review.images.map((image) => ({
              ...image,
              targetState: "pending",
              describe: "ready",
            })),
          } satisfies PhotoRunReview,
        };
      throw new Error(`Unexpected operation ${operation}`);
    });

    render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
    await openCard("Original shirt");
    const nameInput = await screen.findByRole("textbox", {
      name: "New product name",
    });
    await userEvent.clear(nameInput);
    await userEvent.type(nameInput, "My unsaved edit");
    await userEvent.tab();

    expect(
      await screen.findByText("Saved review changed elsewhere"),
    ).toBeVisible();
    expect(nameInput).toHaveValue("My unsaved edit");

    await userEvent.click(
      screen.getByRole("button", { name: "Reload latest" }),
    );
    expect(
      await screen.findByText("Latest saved: Updated elsewhere"),
    ).toBeVisible();
    expect(nameInput).toHaveValue("My unsaved edit");

    await userEvent.click(screen.getByRole("button", { name: "Use latest" }));
    expect(nameInput).toHaveValue("Updated elsewhere");
  },
);

const shirt = (
  groupKey: string,
  name: string,
  updatedAt: string,
  overrides: Partial<PhotoGroupProposal> = {},
): PhotoGroupProposal => ({
  ...proposedSweater,
  groupKey,
  updatedAt,
  product: { kind: "create", create: { name } },
  ...overrides,
});
const FIRST = "2026-09-20T16:01:00.000Z";
const SECOND = "2026-09-20T16:02:00.000Z";
const THIRD = "2026-09-20T16:03:00.000Z";

function presentReview(
  proposals: PhotoGroupProposal[],
  unassignedImageIds: PhotoRunReview["review"]["unassignedImageIds"] = [],
) {
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      lifecycle: { ...review.lifecycle, phase: "ready_for_review" },
      review: {
        ...review.review,
        runStatus: "needs_review",
        proposals,
        unassignedImageIds,
      },
      images: review.images.map((image) => ({
        ...image,
        targetState: "pending",
        describe: "ready",
      })),
    } satisfies PhotoRunReview,
  );
}

const reviewResult = (
  proposals: PhotoGroupProposal[],
  results: ReturnType<typeof reviewPhotoGroupsOutput.parse>["results"] = [],
) => ({
  ok: true as const,
  data: reviewPhotoGroupsOutput.parse({
    ...review.review,
    runStatus: "needs_review",
    proposals,
    results,
    frozenGroupKeys: [],
  }),
});

/** Records each photo write and answers it; reads find nothing. */
function answerWrites(
  answer: (
    operation: string,
    input: unknown,
  ) => ReturnType<typeof reviewResult>,
) {
  const writes: { operation: string; input: unknown }[] = [];
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (
      operation === "photoImport.candidatesBatch" ||
      !operation.startsWith("photoImport.")
    )
      return { ok: true, data: { groups: [] } };
    writes.push({ operation, input });
    return answer(operation, input);
  });
  return writes;
}

// Regression: leaving the field to click Use latest saved the old draft with
// the newly refreshed revision, overwriting the value the reviewer asked for.
it("never saves over a value that changed while typing until the reviewer chooses", async () => {
  presentReview([shirt("shirt", "Original", FIRST)]);
  const writes = answerWrites(() =>
    reviewResult([shirt("shirt", "Kept edit", THIRD)]),
  );
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Original");
  const name = await screen.findByRole("textbox", { name: "New product name" });
  await userEvent.clear(name);
  await userEvent.type(name, "First edit");
  presentReview([shirt("shirt", "Changed elsewhere", SECOND)]);
  await screen.findByText("Latest saved: Changed elsewhere");
  await userEvent.click(screen.getByRole("button", { name: "Use latest" }));
  expect(name).toHaveValue("Changed elsewhere");
  expect(writes).toEqual([]);

  await userEvent.clear(name);
  await userEvent.type(name, "Kept edit");
  presentReview([shirt("shirt", "Changed again", "2026-09-20T16:02:30.000Z")]);
  await screen.findByText("Latest saved: Changed again");
  await userEvent.tab();
  expect(writes).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: "Keep my edit" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.input).toMatchObject({
    groups: [{ product: { create: { name: "Kept edit" } } }],
    expectedRevisions: [
      { groupKey: "shirt", updatedAt: "2026-09-20T16:02:30.000Z" },
    ],
  });
  await waitFor(() =>
    expect(screen.queryByText(/Latest saved:/)).not.toBeInTheDocument(),
  );
});

it("confirms a regroup against the drafts shown when its dialog opened", async () => {
  const roster: PhotoGroupProposal["images"] = [
    { id: imageShortcode.parse("IMG-4K7M"), purpose: "item" },
    { id: imageShortcode.parse("IMG-4K7N"), purpose: "label" },
  ];
  presentReview([shirt("shirt", "Original", FIRST, { images: roster })]);
  const writes = answerWrites(() => {
    throw new Error(
      "Photo group review changed; reload before saving these edits",
    );
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Original");
  await userEvent.click(
    screen.getByRole("button", { name: "Photo IMG-4K7N actions" }),
  );
  await userEvent.click(
    screen.getByRole("menuitem", { name: "Set aside for later" }),
  );
  const dialog = await screen.findByRole("alertdialog");
  presentReview([
    shirt("shirt", "Changed elsewhere", SECOND, { images: roster }),
  ]);
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Set aside for later" }),
  );
  expect(
    await screen.findByText("Saved review changed elsewhere"),
  ).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]?.input).toMatchObject({
    groups: [{ product: { create: { name: "Original" } } }],
    expectedRevisions: [{ groupKey: "shirt", updatedAt: FIRST }],
  });
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
  );
});

// Regression: revisions were read after the pending save landed, so the batch
// also approved another group's change that arrived in the same response.
it("approves what was on screen at the click, advancing only its own save", async () => {
  presentReview([
    shirt("mine", "My shirt", FIRST),
    shirt("other", "Other shirt", FIRST),
  ]);
  let finishSave: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => {
    finishSave = resolve;
  });
  let approved: unknown;
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    const saved = [
      shirt("mine", "My edited shirt", SECOND),
      shirt("other", "Changed elsewhere", THIRD),
    ];
    if (operation === "photoImport.saveGroups") {
      await pending;
      return reviewResult(saved);
    }
    approved = input;
    return reviewResult(saved);
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("My shirt");
  const name = await screen.findByRole("textbox", { name: "New product name" });
  await userEvent.clear(name);
  await userEvent.type(name, "My edited shirt");
  await userEvent.click(screen.getByRole("button", { name: "All items" }));
  await userEvent.click(
    screen.getByRole("button", { name: "Approve 2 ready items" }),
  );
  finishSave();
  await waitFor(() =>
    expect(approved).toMatchObject({
      expectedRevisions: [
        { groupKey: "mine", updatedAt: SECOND },
        { groupKey: "other", updatedAt: FIRST },
      ],
    }),
  );
});

it("sends an empty revision list for a brand-new group and shows it at once", async () => {
  const loose = imageShortcode.parse("IMG-4K7N");
  const existing = shirt("shirt", "Original", FIRST);
  presentReview([existing], [loose]);
  const writes = answerWrites((_operation, input) => {
    const [group] =
      photoImportContract.ops.saveGroups.input.parse(input).groups;
    return reviewResult([
      existing,
      shirt(group!.groupKey, "New from label", SECOND, {
        images: group!.images,
      }),
    ]);
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await userEvent.click(
    await screen.findByRole("button", { name: "Photo IMG-4K7N actions" }),
  );
  await userEvent.click(
    screen.getByRole("menuitem", { name: "Start a new group" }),
  );
  expect(
    await screen.findByRole("button", { name: "New from label" }),
  ).toBeVisible();
  expect(writes[0]?.input).toMatchObject({ expectedRevisions: [] });
  expect(
    screen.queryByRole("button", { name: /Show 1 new/ }),
  ).not.toBeInTheDocument();
});

it("keeps selection while a blocked proposal is ineligible for approval", async () => {
  const picked = shirt("picked", "Picked shirt", FIRST);
  const other = shirt("other", "Other shirt", FIRST);
  presentReview([picked, other]);
  answerOperations({ groups: [] });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await userEvent.click(
    await screen.findByRole("checkbox", { name: /Select Picked shirt/ }),
  );
  await screen.findByRole("button", { name: "Approve 1 selected item" });

  presentReview([
    { ...picked, updatedAt: SECOND, blockedReason: "Check the printed size" },
    other,
  ]);
  expect(
    await screen.findByRole("button", { name: "Approve 0 selected items" }),
  ).toBeDisabled();

  presentReview([{ ...picked, updatedAt: THIRD }, other]);
  expect(
    await screen.findByRole("checkbox", { name: /Select Picked shirt/ }),
  ).toBeChecked();
  await userEvent.click(
    screen.getByRole("button", { name: "Clear selection" }),
  );
  expect(
    screen.getByRole("button", { name: "Approve 2 ready items" }),
  ).toBeEnabled();
});

it("discards only the revision on screen", async () => {
  presentReview([shirt("shirt", "Original", FIRST)]);
  const writes = answerWrites(() =>
    reviewResult([shirt("shirt", "Original", SECOND, { state: "discarded" })]),
  );
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Original");
  await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).toMatchObject({
    operation: "photoImport.discardGroup",
    input: { groupKey: "shirt", expectedRevision: FIRST },
  });
});

const bedroomCloset = locationShortcode.parse("LOC-7M4K");
const stagedInBedroom: NonNullable<PhotoGroupProposal["inventory"]> = {
  locationId: bedroomCloset,
  locationName: "Bedroom closet",
  quantity: 1,
  mode: "create",
};

/** An open receive for a Product that already has two in the hall closet. */
function presentStockedShirt(
  inventory: PhotoGroupProposal["inventory"],
  answer?: (
    operation: string,
    proposal: PhotoGroupProposal,
  ) => PhotoRunReview | undefined,
) {
  const productId = productShortcode.parse("PRD-4K7M");
  const entryId = inventoryShortcode.parse("INV-4K7M");
  const hallCloset = locationShortcode.parse("LOC-4K7M");
  const saves: PhotoGroupProposalGroup[] = [];
  const approvals: (string[] | undefined)[] = [];
  let proposal: PhotoGroupProposal = {
    ...proposedSweater,
    groupKey: "stocked-shirt",
    product: {
      kind: "existing",
      existing: { id: productId, name: "Blue oxford", coverUrl: null },
    },
    review: {
      observedName: "Blue oxford",
      unresolvedReason: null,
      stockIntent: "receive",
      observedIdentity: {
        color: "Blue",
        size: "M",
        careInstructions: "Wash warm",
      },
    },
    inventory,
  };
  presentProposal(proposal);
  const existingStockEntry = mock(productListInventoryEntryOut, {
    overrides: {
      id: entryId,
      placement: "stock",
      location: { id: hallCloset, name: "Hall closet" },
      fields: {
        amount: {
          current: {
            assignment: {
              kind: "value",
              value: { value: 2, unit: "each" },
              ownership: { kind: "record" },
            },
            controls: {
              kind: "editable",
              canSetNone: false,
              canConfirm: false,
              reset: { kind: "unavailable" },
            },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "value", value: { value: 2, unit: "each" } },
              provenance: { kind: "own", ownership: { kind: "record" } },
            },
          },
        },
      },
    },
  });
  const current = mock(photoProductEvidence, {
    overrides: {
      id: productId,
      name: "Blue oxford",
      color: "Blue",
      size: "M",
      careInstructions: null,
      stockReceiptAllowed: true,
      inventoryEntries: [existingStockEntry],
    },
  });
  harness.queryClient.setQueryData(
    photoImport.productEvidence.queryKey({ runId: RUN_ID, productId }),
    current,
  );
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    const answered = answer?.(operation, proposal);
    if (answered) return { ok: true, data: answered };
    if (operation === "photoImport.candidatesBatch")
      return { ok: true, data: { groups: [] } };
    if (operation === "photoImport.productEvidence")
      return { ok: true, data: current };
    if (operation.startsWith("location."))
      return {
        ok: true,
        data: {
          data: [
            mock(locationPickerItemOut, {
              overrides: {
                id: hallCloset,
                name: "Hall closet",
                ancestors: [],
                coverImage: null,
              },
            }),
          ],
          count: 1,
        },
      };
    if (operation === "photoImport.approveGroups") {
      const { groupKeys } =
        photoImportContract.ops.approveGroups.input.parse(input);
      approvals.push(groupKeys);
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [proposal],
          results: [],
          frozenGroupKeys: [],
        }),
      };
    }
    if (operation !== "photoImport.saveGroups")
      throw new Error(`Unexpected operation ${operation}`);
    const body = photoImportContract.ops.saveGroups.input.parse(input);
    const group = body.groups[0]!;
    saves.push(group);
    const savedInventory = group.inventory
      ? {
          locationId: group.inventory.locationId,
          locationName: "Bedroom closet",
          quantity: group.inventory.quantity,
          mode: group.inventory.mode,
          existingEntryId: group.inventory.existingEntryId,
          anotherCopy: group.inventory.anotherCopy,
        }
      : null;
    proposal = {
      ...proposal,
      review: group.review,
      inventory: savedInventory,
    };
    return {
      ok: true,
      data: reviewPhotoGroupsOutput.parse({
        ...review.review,
        proposals: [proposal],
        results: [],
        frozenGroupKeys: [],
      }),
    };
  });
  return { saves, approvals };
}

it("offers explicit Already counted, Move whole stock, and Another copy decisions when stock already exists", async () => {
  const { saves } = presentStockedShirt(stagedInBedroom);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Blue oxford");

  expect(
    await screen.findByText("Stock already exists for this Product"),
  ).toBeVisible();
  expect(screen.getByText(/Observed from photos/)).toBeVisible();
  expect(screen.getByText("Wash warm")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Another copy" }));
  await waitFor(() => expect(saves.at(-1)?.inventory?.anotherCopy).toBe(true));

  await userEvent.click(
    screen.getByRole("button", { name: "Move whole stock" }),
  );
  expect(
    await screen.findByText(
      /Choose a destination location to stage moving all 2/,
    ),
  ).toBeVisible();

  await userEvent.click(
    screen.getByRole("button", { name: "Cancel staged move" }),
  );
  await waitFor(() => expect(saves.at(-1)?.inventory).toBeUndefined());
});

it("requires choosing Another copy before any stock edit can claim one", async () => {
  const { saves } = presentStockedShirt(stagedInBedroom);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Blue oxford");

  // An agent's undecided receipt is not shown or treated as a chosen copy.
  const decision = await screen.findByRole("combobox", {
    name: "stock decision",
  });
  await screen.findByText("Stock already exists for this Product");
  expect(decision).toHaveTextContent("Choose a stock decision");
  expect(screen.queryByText("Receive into")).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Qty" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Use household ownership" }),
  ).toBeNull();
  expect(saves).toEqual([]);

  await userEvent.click(screen.getByRole("button", { name: "Another copy" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  const quantity = await screen.findByRole("textbox", { name: "Qty" });
  expect(decision).toHaveTextContent("Yes, add to inventory (another copy)");
  await waitFor(() => expect(quantity).toBeEnabled());
  await userEvent.clear(quantity);
  await userEvent.type(quantity, "3");
  await userEvent.tab();
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]?.inventory).toMatchObject({
    quantity: 3,
    anotherCopy: true,
  });
});

it("keeps an explicit Another copy choice until a location is picked", async () => {
  const { saves } = presentStockedShirt(null);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Blue oxford");
  await screen.findByText("Stock already exists for this Product");
  expect(screen.queryByText("Receive into")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Another copy" }));
  await waitFor(() => expect(saves).toHaveLength(1));
  expect(saves[0]).toMatchObject({ review: { stockIntent: "receive" } });
  expect(saves[0]?.inventory).toBeUndefined();

  const picker = await screen.findByRole("combobox", { name: "location" });
  await waitFor(() => expect(picker).toBeEnabled());
  await userEvent.click(picker);
  await userEvent.click(
    await screen.findByRole("option", { name: /Hall closet/ }),
  );
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]?.inventory).toMatchObject({
    mode: "add",
    quantity: 1,
    anotherCopy: true,
  });
});

it("holds approval in detail and on the Shelf until a started move has a destination", async () => {
  const { approvals } = presentStockedShirt({
    ...stagedInBedroom,
    anotherCopy: true,
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Blue oxford");
  await screen.findByText("Stock already exists for this Product");
  const approve = screen.getByRole("button", { name: /and add 1/ });
  await userEvent.click(
    screen.getByRole("button", { name: "Move whole stock" }),
  );
  const unfinished = await screen.findByText(
    /Choose a destination location to stage moving/,
  );
  await userEvent.click(approve);
  // Refusing approval sends the member back to the unfinished move.
  await waitFor(() =>
    expect(unfinished.closest('[tabindex="-1"]')).toHaveFocus(),
  );
  expect(approvals).toEqual([]);

  await userEvent.click(screen.getByRole("button", { name: "All items" }));
  const approveAll = await screen.findByRole("button", {
    name: "Approve 1 ready item",
  });
  await userEvent.click(approveAll);
  await waitFor(() => expect(approveAll).toBeEnabled());
  expect(approvals).toEqual([]);

  await openCard("Blue oxford");
  await userEvent.click(
    screen.getByRole("button", { name: "Cancel staged move" }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: /Apply and attach/ }),
  );
  await waitFor(() => expect(approvals).toEqual([["stocked-shirt"]]));
});

// Regression: discarding cleared the approval hold but left the move open, so
// approval could apply the previous decision under it.
it("closes an unfinished move when its unsaved edits are discarded after a conflict", async () => {
  presentStockedShirt(
    { ...stagedInBedroom, anotherCopy: true },
    (operation, proposal) => {
      if (operation === "photoImport.saveGroups")
        throw new Error("Photo group review changed; reload before saving");
      if (operation !== "photoImport.review") return undefined;
      return harness.queryClient.setQueryData<PhotoRunReview>(
        photoImport.review.queryKey({ runId: RUN_ID }),
        (old) =>
          old && {
            ...old,
            review: {
              ...old.review,
              proposals: [{ ...proposal, updatedAt: THIRD }],
            },
          },
      );
    },
  );
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Blue oxford");
  await screen.findByText("Stock already exists for this Product");
  await userEvent.click(
    screen.getByRole("button", { name: "Move whole stock" }),
  );
  await screen.findByText(/Choose a destination location to stage moving/);
  await userEvent.click(
    screen.getAllByRole("button", { name: /^Photo IMG-.* actions$/ })[0]!,
  );
  await userEvent.click(
    screen.getByRole("menuitem", { name: "Set aside for later" }),
  );
  await userEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Set aside for later",
    }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Discard unsaved edits" }),
  );
  await waitFor(() =>
    expect(
      screen.queryByText("Saved review changed elsewhere"),
    ).not.toBeInTheDocument(),
  );
  expect(
    screen.queryByText(/Choose a destination location to stage moving/),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("combobox", { name: "stock decision" }),
  ).toHaveTextContent("Yes, add to inventory (another copy)");
});

it("sends the merge dialog's extra-views answer and refuses copies of a staged move", async () => {
  const revision = (groupKey: string, updatedAt: string) => ({
    groupKey,
    updatedAt,
  });
  const from = revision("from-shirt", "2026-09-20T16:01:00.000Z");
  const into = revision("into-shirt", "2026-09-20T16:02:00.000Z");
  const row = (
    { groupKey, updatedAt }: typeof from,
    name: string,
    image: string,
    inventory: PhotoGroupProposal["inventory"],
  ): PhotoGroupProposal => ({
    ...proposedSweater,
    groupKey,
    updatedAt,
    images: [{ id: imageShortcode.parse(image), purpose: "item" }],
    product: { kind: "create", create: { name } },
    inventory,
    review: {
      observedName: name,
      unresolvedReason: null,
      stockIntent: "receive",
    },
  });
  const present = (
    source: PhotoGroupProposal["inventory"],
    kept: PhotoGroupProposal["inventory"] = stagedInBedroom,
  ) => {
    presentProposal();
    harness.queryClient.setQueryData(
      photoImport.review.queryKey({ runId: RUN_ID }),
      (old: PhotoRunReview | undefined) =>
        old && {
          ...old,
          review: {
            ...old.review,
            proposals: [
              row(from, "Source shirt", "IMG-4K7M", source),
              row(into, "Kept shirt", "IMG-4K7P", kept),
            ],
          },
        },
    );
  };
  const saves: unknown[] = [];
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "photoImport.saveGroups") {
      const body = photoImportContract.ops.saveGroups.input.parse(input);
      saves.push(body.extraViewMerges);
      return {
        ok: true,
        data: reviewPhotoGroupsOutput.parse({
          ...review.review,
          proposals: [row(into, "Kept shirt", "IMG-4K7P", stagedInBedroom)],
          results: [],
          frozenGroupKeys: [],
        }),
      };
    }
    return { ok: true, data: { groups: [] } };
  });
  present({
    ...stagedInBedroom,
    mode: "move",
    quantity: 3,
    existingEntryId: inventoryShortcode.parse("INV-4K7M"),
  });
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await openCard("Source shirt");
  await userEvent.click(
    screen.getByRole("button", { name: "Combine photo groups…" }),
  );
  await userEvent.click(screen.getByRole("menuitem", { name: "Kept shirt" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(
    within(dialog).getByRole("radio", { name: "Additional copies" }),
  ).toBeDisabled();
  expect(within(dialog).getByText(/has a staged move/)).toBeVisible();

  // With no location, a combined count has nowhere to be kept.
  present(null, null);
  expect(
    await within(dialog).findByText(/Choose a location on one of these groups/),
  ).toBeVisible();
  expect(
    within(dialog).getByRole("radio", { name: "Additional copies" }),
  ).toBeDisabled();
  expect(
    within(dialog).getByRole("button", { name: "Confirm merge" }),
  ).toBeDisabled();

  present(stagedInBedroom);
  await waitFor(() =>
    expect(
      within(dialog).getByRole("radio", { name: "Additional copies" }),
    ).toBeEnabled(),
  );
  await userEvent.click(
    within(dialog).getByRole("radio", { name: /Extra views/ }),
  );
  await userEvent.click(
    within(dialog).getByRole("button", { name: "Confirm merge" }),
  );
  await waitFor(() => expect(saves).toEqual([[{ from, into }]]));
});

async function choosePhotoLayout(current: string, next: string) {
  const trigger = await screen.findByRole("button", { name: "Display" });
  if (trigger.getAttribute("aria-expanded") !== "true")
    await userEvent.click(trigger);
  await userEvent.click(
    await screen.findByRole("button", {
      name: `Photo review view: ${current}`,
    }),
  );
  await userEvent.click(
    await screen.findByRole("menuitem", { name: `${next} view` }),
  );
  if (trigger.isConnected && trigger.getAttribute("aria-expanded") === "true")
    await userEvent.keyboard("{Escape}");
}

it("switches through Display Layout and edits selected proposals without approving them", async () => {
  const label = imageShortcode.parse("IMG-4K7N");
  const primary = imageShortcode.parse("IMG-4K7M");
  const held = shirt("held", "Label check shirt", FIRST, {
    blockedReason: "Check the label",
    images: [
      { id: label, purpose: "label" },
      { id: primary, purpose: "item" },
    ],
  });
  const ready = shirt("ready", "Ready shirt", FIRST);
  const other = shirt("other", "Other shirt", FIRST);
  let proposals = [held, ready, other];
  presentReview(proposals);
  const writes = answerWrites((operation, input) => {
    expect(operation).toBe("photoImport.saveGroups");
    const groups = (input as { groups: PhotoGroupProposalGroup[] }).groups;
    proposals = proposals.map((proposal) => {
      const next = groups.find((group) => group.groupKey === proposal.groupKey);
      return next?.product.kind === "create"
        ? { ...proposal, product: next.product, updatedAt: SECOND }
        : proposal;
    });
    return reviewResult(proposals);
  });
  await page.viewport(1440, 900);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await choosePhotoLayout("Cards", "List");
  const pane = await screen.findByRole("region", {
    name: "Photo review table",
  });
  const primaryPhoto = within(pane).getAllByRole("button", {
    name: "Open primary photo",
  })[0]!;
  const more = within(pane).getByRole("button", {
    name: "Open additional photo",
  });
  expect(primaryPhoto.querySelector("img")?.getAttribute("src")).toContain(
    primary,
  );
  expect(more.querySelector("img")?.getAttribute("src")).toContain(label);
  expect(primaryPhoto.closest("tr")?.getBoundingClientRect().height).toBe(112);
  expect(within(pane).getByText("Needs attention")).toBeVisible();
  expect(within(pane).getByText("Ready to approve")).toBeVisible();

  await userEvent.click(
    within(pane).getByRole("checkbox", {
      name: /Select row .*Label check shirt/,
    }),
  );
  expect(
    screen.getByRole("button", { name: "Approve 0 selected items" }),
  ).toBeDisabled();
  await userEvent.click(
    within(pane).getByRole("checkbox", { name: /Select row .*Ready shirt/ }),
  );

  await userEvent.click(screen.getByRole("button", { name: "Bulk edit" }));
  const edit = await screen.findByRole("dialog", {
    name: /Bulk edit 2 proposals/i,
  });
  await userEvent.type(
    within(edit).getByRole("textbox", { name: "Size" }),
    "XL",
  );
  await userEvent.click(within(edit).getByRole("button", { name: "Update" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]?.input).toMatchObject({
    groups: [
      { groupKey: "held", product: { create: { size: "XL" } } },
      { groupKey: "ready", product: { create: { size: "XL" } } },
    ],
    expectedRevisions: [
      { groupKey: "held", updatedAt: FIRST },
      { groupKey: "ready", updatedAt: FIRST },
    ],
  });
  await waitFor(() => expect(edit).not.toBeInTheDocument());
  await choosePhotoLayout("List", "Cards");
  expect(
    screen.getByRole("checkbox", { name: /Select Ready shirt/ }),
  ).toBeChecked();
  expect(
    screen.getByRole("checkbox", { name: /Select Label check shirt/ }),
  ).toBeChecked();
});

it("opens the shared bulk destination editor at phone width", async () => {
  const current = locationShortcode.parse("LOC-4K7M");
  const target = locationShortcode.parse("LOC-4K7N");
  const brand = vendorShortcode.parse("VEN-4K7M");
  const cover = "https://images.example/fixture-location.jpg";
  const draft = shirt("receive", "Fixture garment", FIRST, {
    product: {
      kind: "create",
      create: { name: "Fixture garment", brandId: brand },
    },
    brandEvidence: [
      {
        name: "Fixture apparel",
        imageIds: [imageShortcode.parse("IMG-4K7M")],
        matches: [{ id: brand, name: "Fixture apparel" }],
      },
    ],
    inventory: {
      locationId: current,
      locationName: "Fixture closet",
      quantity: 2,
      mode: "create",
    },
  });
  presentReview([draft]);
  const saves: PhotoGroupProposalGroup[] = [];
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entityMedia.displayImages")
      return {
        ok: true,
        data: {
          [`location:${current}`]: { url: cover },
        },
      };
    if (operation.startsWith("location."))
      return {
        ok: true,
        data: {
          data: [
            mock(locationPickerItemOut, {
              overrides: {
                id: target,
                name: "Fixture dresser",
                ancestors: [],
                coverImage: null,
              },
            }),
          ],
          count: 1,
        },
      };
    if (operation !== "photoImport.saveGroups")
      return { ok: true, data: { groups: [] } };
    const request = photoImportContract.ops.saveGroups.input.parse(input);
    saves.push(...request.groups);
    const inventory = request.groups[0]?.inventory;
    if (!inventory) throw new Error("Expected a proposal destination");
    return reviewResult([
      {
        ...draft,
        inventory: { ...inventory, locationName: "Fixture dresser" },
        updatedAt: SECOND,
      },
    ]);
  });
  await page.viewport(375, 812);
  const previousTheme = document.documentElement.dataset.theme;
  document.documentElement.dataset.theme = "dark";
  try {
    render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
    await choosePhotoLayout("Cards", "List");
    const pane = await screen.findByRole("region", {
      name: "Photo review table",
    });
    const row = within(pane)
      .getByRole("button", { name: "Fixture garment" })
      .closest("tr");
    expect(row?.getBoundingClientRect().height).toBe(112);
    expect(pane.scrollWidth).toBeGreaterThan(pane.clientWidth);
    expect(
      within(pane).getByRole("link", { name: "Fixture apparel" }),
    ).toHaveAttribute("href", expect.stringContaining(brand));
    const destination = within(pane).getByRole("link", {
      name: "Fixture closet",
    });
    await waitFor(() =>
      expect(destination.querySelector("img")).toHaveAttribute(
        "src",
        expect.stringContaining(cover),
      ),
    );
    await userEvent.click(
      within(pane).getByRole("checkbox", {
        name: /Select row .*Fixture garment/,
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Receive into" }));
    const editor = await screen.findByRole("dialog", {
      name: /Bulk edit 1 proposal/i,
    });
    const location = within(editor).getByRole("combobox", {
      name: /location/i,
    });
    await userEvent.click(location);
    await userEvent.click(
      await screen.findByRole("option", { name: /Fixture dresser/i }),
    );
    await userEvent.click(
      within(editor).getByRole("button", { name: "Update" }),
    );
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]?.inventory).toMatchObject({
      locationId: target,
      quantity: 2,
      mode: "create",
    });
    expect(
      await within(pane).findByText("Fixture dresser"),
    ).toBeInTheDocument();
  } finally {
    if (previousTheme === undefined)
      delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = previousTheme;
  }
});

it("keeps the last row of a 232-item virtual table in view after closing detail", async () => {
  presentReview(
    Array.from({ length: 232 }, (_, index) =>
      shirt(`shirt-${index}`, `Fixture shirt ${index + 1}`, FIRST),
    ),
  );
  answerWrites(() => {
    throw new Error("Browsing the table cannot write a proposal");
  });
  await page.viewport(1440, 900);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await choosePhotoLayout("Cards", "List");
  const pane = await screen.findByRole("region", {
    name: "Photo review table",
  });
  const workspace = screen.getByRole("dialog", { name: "Photo review" });
  expect(workspace.getBoundingClientRect().width).toBe(1440);
  expect(workspace.getBoundingClientRect().height).toBe(900);
  expect(pane.clientHeight).toBeGreaterThan(5.75 * 112);
  expect(pane.clientWidth).toBeGreaterThan(1300);
  const heading = pane.querySelector("thead")!;
  const band = within(pane)
    .getByRole("heading", { name: "Ready to approve" })
    .closest('[data-slot="list-section-header"]')!;
  expect(band.closest("tr")?.getBoundingClientRect().height).toBe(28);
  pane.scrollTop = 30 * 112 + 50;
  await waitFor(() => {
    expect(
      Math.abs(
        band.getBoundingClientRect().top -
          heading.getBoundingClientRect().bottom,
      ),
    ).toBeLessThanOrEqual(1);
  });
  expect(within(pane).getAllByRole("checkbox").length).toBeLessThan(232);
  expect(
    screen.queryByRole("navigation", { name: /pagination/i }),
  ).not.toBeInTheDocument();
  pane.scrollTop = pane.scrollHeight;
  await waitFor(() =>
    expect(
      within(pane).getByRole("button", { name: "Fixture shirt 232" }),
    ).toBeVisible(),
  );
  const lastRow = within(pane).getByRole("button", {
    name: "Fixture shirt 232",
  });
  await userEvent.click(lastRow);
  await waitFor(() => expect(pane.clientHeight).toBe(0));
  await userEvent.click(
    await screen.findByRole("button", { name: "All items" }),
  );
  // Let the dialog reopen and restore its offset before querying the
  // virtual rows. A role scan on every mutation can stall the next frame.
  await waitFor(
    () => {
      expect(pane.scrollTop).toBeGreaterThan(200 * 112);
      const restored = within(pane).getByRole("button", {
        name: "Fixture shirt 232",
      });
      expect(restored).toBeVisible();
      const row = restored.getBoundingClientRect();
      expect(row.top).toBeGreaterThanOrEqual(
        heading.getBoundingClientRect().bottom,
      );
      expect(row.bottom).toBeLessThanOrEqual(
        pane.getBoundingClientRect().bottom + 1,
      );
    },
    { container: pane, timeout: 10_000 },
  );
});

it("shows the same rows after detail opens just after a scroll", async () => {
  presentReview(
    Array.from({ length: 232 }, (_, index) =>
      shirt(`shirt-${index}`, `Fixture shirt ${index + 1}`, FIRST),
    ),
  );
  await page.viewport(1440, 900);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await choosePhotoLayout("Cards", "List");
  const pane = await screen.findByRole("region", {
    name: "Photo review table",
  });
  const top = 100 * 112;
  pane.scrollTop = top;
  const name = { name: "Fixture shirt 103" };
  const row = await within(pane).findByRole("button", name);
  // The table reads its offset again 150 ms after a scroll, by then hidden.
  pane.dispatchEvent(new Event("scroll"));
  row.click();
  await waitFor(() => expect(pane.clientHeight).toBe(0));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await userEvent.click(
    await screen.findByRole("button", { name: "All items" }),
  );
  await waitFor(() => expect(pane.scrollTop).toBe(top));
  expect(await within(pane).findByRole("button", name)).toBeVisible();
});

it("keeps 232 proposals in one table and resumes only the interrupted approval slice", async () => {
  let proposals = Array.from({ length: 232 }, (_, index) =>
    shirt(`shirt-${index}`, `Fixture shirt ${index + 1}`, FIRST),
  );
  presentReview(proposals);
  let interrupted = false;
  const writes = answerWrites((_operation, input) => {
    const keys = (input as { groupKeys: string[] }).groupKeys;
    if (keys[0] === "shirt-200" && !interrupted) {
      interrupted = true;
      throw new Error("Synthetic response interrupted");
    }
    const completed = new Set(keys.filter((key) => key !== "shirt-200"));
    proposals = proposals.map((row) =>
      completed.has(row.groupKey) ? { ...row, state: "committed" } : row,
    );
    return reviewResult(
      proposals,
      keys.map((groupKey) =>
        completed.has(groupKey)
          ? { groupKey, outcome: "committed" }
          : { groupKey, outcome: "stale", error: "Review the changed draft." },
      ),
    );
  });
  await page.viewport(1440, 900);
  render(<PhotoImportRunView run={run} />, { wrapper: harness.wrapper });
  await choosePhotoLayout("Cards", "List");
  const pane = await screen.findByRole("region", {
    name: "Photo review table",
  });
  pane.scrollTop = 0;
  await userEvent.click(
    within(pane).getByRole("checkbox", { name: "Select all" }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Approve 232 selected items" }),
  );
  const resume = await screen.findByRole(
    "button",
    { name: "Resume approval" },
    { timeout: 10_000 },
  );
  expect(resume.closest("[data-photo-action-bar]")).toHaveTextContent(
    "Synthetic response interrupted",
  );
  expect(writes).toHaveLength(2);
  expect(writes[0]?.input).toMatchObject({
    groupKeys: Array.from({ length: 200 }, (_, index) => `shirt-${index}`),
  });
  expect(writes[1]?.input).toMatchObject({
    groupKeys: Array.from({ length: 32 }, (_, index) => `shirt-${index + 200}`),
  });
  expect(proposals.filter((row) => row.state === "committed")).toHaveLength(
    200,
  );
  await userEvent.click(resume);
  await screen.findByText(
    "231 of 232 approved · 1 needs review",
    {},
    { timeout: 10_000 },
  );
  expect(writes).toHaveLength(3);
  expect(writes[2]).toEqual(writes[1]);
  expect(proposals.filter((row) => row.state === "committed")).toHaveLength(
    231,
  );
});

it("lets a member switch a photo between item, packaging, and label and sorts packaging after item", async () => {
  const closet = locationShortcode.parse("LOC-4K7M");
  const imgBag = imageShortcode.parse("IMG-4K7M");
  const imgItem = imageShortcode.parse("IMG-4K7N");
  const imgLabel = imageShortcode.parse("IMG-4K7P");
  let rows: PhotoGroupProposal[] = [
    {
      ...committedSweater,
      groupKey: "tote-packaging",
      state: "proposed",
      committedProduct: null,
      committedAt: null,
      updatedAt: "2026-09-20T16:01:00.000Z",
      images: [
        { id: imgBag, purpose: "item" },
        { id: imgItem, purpose: "item" },
        { id: imgLabel, purpose: "label" },
      ],
      product: {
        kind: "create",
        create: { name: "Synthetic Canvas Tote — Tan" },
      },
      inventory: {
        locationId: closet,
        locationName: "Closet",
        quantity: 1,
        mode: "create",
      },
      review: {
        observedName: "Synthetic Canvas Tote — Tan",
        unresolvedReason: null,
        stockIntent: "receive",
      },
    },
  ];
  const savedPurposes: Array<{ id: string; purpose: string }[]> = [];
  harness.queryClient.setQueryData(
    photoImport.review.queryKey({ runId: RUN_ID }),
    {
      ...review,
      lifecycle: { ...review.lifecycle, phase: "ready_for_review" },
      review: {
        ...review.review,
        runStatus: "needs_review",
        proposals: rows,
        unassignedImageIds: [],
      },
      images: [
        photo("IMG-4K7M", 1, "pending", {
          description: "Closed cloth dust bag",
        }),
        photo("IMG-4K7N", 2, "pending", { description: "Tan canvas tote" }),
        photo("IMG-4K7P", 3, "pending", { recognizedText: "100% Cotton" }),
      ].map((entry) => ({ ...entry, describe: "ready" })),
    } satisfies PhotoRunReview,
  );
  answerWrites((_operation, input) => {
    const group = (input as { groups?: PhotoGroupProposalGroup[] }).groups?.[0];
    if (group) {
      savedPurposes.push(group.images);
      rows = rows.map((row) =>
        row.groupKey === group.groupKey
          ? {
              ...row,
              images: group.images,
              updatedAt: "2026-09-20T16:02:00.000Z",
            }
          : row,
      );
    }
    return reviewResult(rows);
  });

  render(<PhotoImportRunView run={{ ...run, status: "needs_review" }} />, {
    wrapper: harness.wrapper,
  });
  await userEvent.click(
    await screen.findByRole("button", { name: /Synthetic Canvas Tote — Tan/ }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Photo IMG-4K7M actions" }),
  );
  expect(
    await screen.findByRole("menuitem", { name: "Mark as label photo" }),
  ).toBeInTheDocument();
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Mark as packaging photo" }),
  );

  await waitFor(() =>
    expect(savedPurposes[0]).toEqual([
      { id: imgBag, purpose: "packaging" },
      { id: imgItem, purpose: "item" },
      { id: imgLabel, purpose: "label" },
    ]),
  );
  expect(await screen.findByText("Packaging")).toBeVisible();

  // Re-open menu on the packaging photo: offers item and label, not packaging.
  await userEvent.click(
    screen.getByRole("button", { name: "Photo IMG-4K7M actions" }),
  );
  expect(
    await screen.findByRole("menuitem", { name: "Mark as item photo" }),
  ).toBeInTheDocument();
  expect(
    await screen.findByRole("menuitem", { name: "Mark as label photo" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("menuitem", { name: "Mark as packaging photo" }),
  ).not.toBeInTheDocument();
});
