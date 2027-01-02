import { describe, expect, it } from "vite-plus/test";

import {
  buildRunWorkPresentation,
  humanizeRunLogEvent,
  humanizeRunLogSource,
  orderedRunWorkSlots,
  partitionRunCommands,
} from "./run-work-presentation";

describe("run-work-presentation", () => {
  it("maps failure notices, browser repair notices, and command placement", () => {
    const presentation = buildRunWorkPresentation({
      purpose: "purchase_repair",
      status: "needs_review",
      endedAt: null,
      failureCode: "execution_limit",
      dispatchError: "Daily budget exceeded",
      stateReason: "Confirm order number",
      availableCommands: [
        {
          id: "retry",
          label: "Retry",
          tone: "primary",
          description: "Retry",
          confirm: false,
          revision: "r1",
        },
        {
          id: "cancel",
          label: "Stop run",
          tone: "destructive",
          description: "Stop",
          confirm: true,
          revision: "r1",
        },
      ],
    });

    expect(presentation.isFailedOrStopped).toBe(true);
    expect(presentation.failureNotice).toEqual({
      title: "AI funding limit reached",
      detail: "Daily budget exceeded",
    });
    expect(presentation.notices.map((n) => n.id)).toEqual([
      "run.failure",
      "run.repair",
    ]);
    expect(presentation.notices[1]?.webHandoff).toEqual({
      label: "Open browser repair on web",
      section: "work",
    });
    expect(presentation.commandPlacement).toEqual({
      barIds: ["retry"],
      menuIds: ["cancel"],
    });
  });

  it("suppresses photo progress and reports empty batch message for ended photo runs with no photos", () => {
    const presentation = buildRunWorkPresentation({
      purpose: "photo_inventory",
      status: "completed",
      endedAt: "2026-09-20T16:00:00.000Z",
      hasPhotosOrProposals: false,
    });
    expect(presentation.awaitsPhotoReview).toBe(true);
    expect(presentation.shouldShowPhotoProgress).toBe(false);
    expect(presentation.emptyPhotoBatchMessage).toBe(
      "No photos have been uploaded for this batch.",
    );
    expect(presentation.emptyWorkOutcome).toBe(
      "Completed with no recorded changes.",
    );
  });

  it("orders work slots without run.results and humanizes telemetry logs", () => {
    expect(
      orderedRunWorkSlots(
        [
          "run.results",
          "run.import-stats",
          "run.open-work",
          "run.live-progress",
        ],
        true,
      ),
    ).toEqual(["run.open-work", "run.live-progress", "run.import-stats"]);

    expect(
      partitionRunCommands([
        {
          id: "retry",
          label: "Retry",
          tone: "primary",
          description: "",
          confirm: false,
          revision: "1",
        },
        {
          id: "resume",
          label: "Resume",
          tone: "outline",
          description: "",
          confirm: false,
          revision: "1",
        },
        {
          id: "pause",
          label: "Pause",
          tone: "outline",
          description: "",
          confirm: false,
          revision: "1",
        },
        {
          id: "restart",
          label: "Restart",
          tone: "outline",
          description: "",
          confirm: false,
          revision: "1",
        },
      ]),
    ).toEqual({
      barIds: ["retry", "resume", "pause"],
      menuIds: ["restart"],
    });

    expect(humanizeRunLogEvent("ai.http_url_fetch_id")).toBe(
      "AI HTTP URL fetch ID",
    );
    expect(humanizeRunLogSource("mac")).toBe("Mac log");
  });
});
