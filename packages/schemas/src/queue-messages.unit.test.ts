import { describe, expect, it } from "vite-plus/test";

import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  backgroundTaskMessageSchema,
} from "./queue-messages";

describe("background task messages", () => {
  // `image.metadata` keys its pass `<imageId>:<object key>`; an uploaded
  // original's object key alone can run past 250 characters. A permit the
  // consumer cannot parse never runs its reserved pass, so its lease lapses.
  it("carries a dispatched pass whose key embeds a full 1,024-byte R2 object key", () => {
    const key = `00000000-0000-4000-8000-000000000001:${"o".repeat(1024)}`;
    const parsed = backgroundTaskMessageSchema.safeParse({
      version: BACKGROUND_TASK_MESSAGE_VERSION,
      queueType: "background",
      admitted: true,
      dispatchPasses: [{ name: "image.metadata", key, token: "synthetic" }],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.dispatchPasses?.[0]?.key).toBe(key);

    const oversized = backgroundTaskMessageSchema.safeParse({
      version: BACKGROUND_TASK_MESSAGE_VERSION,
      queueType: "background",
      admitted: true,
      dispatchPasses: [
        { name: "image.metadata", key: "k".repeat(1153), token: "synthetic" },
      ],
    });
    expect(oversized.success).toBe(false);
  });
});
