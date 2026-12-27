import { describe, expect, it } from "vite-plus/test";

import {
  doorbellFrame,
  doorbellRing,
  isImageProcessingOnlyChanges,
  mergeDatabaseChanges,
  type DatabaseChanges,
} from "./doorbell";

describe("record change hints", () => {
  it("validates the new wire shape and rejects oversized record sets", () => {
    expect(
      doorbellRing.parse({
        type: "ring",
        topic: "household.changed",
        changes: { imageJob: ["IPR-A3F2"], image: null },
      }).changes,
    ).toEqual({ imageJob: ["IPR-A3F2"], image: null });
    expect(
      doorbellRing.safeParse({
        type: "ring",
        topic: "household.changed",
        changes: {
          imageJob: Array.from({ length: 201 }, (_, i) => `IPR-${i}`),
        },
      }).success,
    ).toBe(false);
  });
  it("greets image work as ready only on its own topic", () => {
    expect(
      doorbellFrame.parse({ type: "ready", topic: "imageProcessing.work" }),
    ).toEqual({ type: "ready", topic: "imageProcessing.work" });
    expect(
      doorbellFrame.safeParse({ type: "ready", topic: "household.changed" })
        .success,
    ).toBe(false);
  });
  it("unions ids, absorbs them into null in either order, and collapses large batches", () => {
    const changes: DatabaseChanges = {};
    mergeDatabaseChanges(changes, { imageJob: ["IPR-A3F2"] });
    mergeDatabaseChanges(changes, {
      imageJob: ["IPR-A3F2", "IPR-B4G3"],
      image: null,
    });
    expect(changes.imageJob).toEqual(["IPR-A3F2", "IPR-B4G3"]);
    mergeDatabaseChanges(changes, { imageJob: null, image: ["IMG-A3F2"] });
    expect(changes).toEqual({ imageJob: null, image: null });
    const capped: DatabaseChanges = {};
    mergeDatabaseChanges(capped, {
      task: Array.from({ length: 200 }, (_, i) => `TSK-${i}`),
    });
    expect(capped.task).toHaveLength(200);
    mergeDatabaseChanges(capped, { task: ["TSK-EXTRA"] });
    expect(capped.task).toBeNull();
  });

  it("distinguishes processing-only change hints from ordinary and mixed hints", () => {
    expect(
      isImageProcessingOnlyChanges({
        imageJob: ["IPR-A3F2"],
        imageStatus: ["IMG-A3F2"],
      }),
    ).toBe(true);
    expect(
      isImageProcessingOnlyChanges({
        imageJob: ["IPR-A3F2"],
        imageStatus: ["IMG-A3F2"],
        imagePicture: ["IMG-A3F2"],
      }),
    ).toBe(true);
    expect(
      isImageProcessingOnlyChanges({
        imageStatus: ["IMG-A3F2"],
        product: ["PRD-A3F2"],
      }),
    ).toBe(false);
    expect(isImageProcessingOnlyChanges({ image: ["IMG-A3F2"] })).toBe(false);
    expect(isImageProcessingOnlyChanges({})).toBe(false);
  });
});
