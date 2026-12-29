import { withTestDb } from "tooling/test/test-setup";
import { expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";

import { appendPiMessages, readPiMessages } from "./session-store";

const ctx = withTestDb();

it("reads later batches after every earlier line even in the same millisecond", async () => {
  const run = await insertFieldsFixture(ctx.db, "run", {
    purpose: "member_session",
    trigger: "manual",
    status: "running",
    actorUserId: ctx.actor.userId,
    actorName: "Synthetic tester",
    actorEmail: "synthetic-tester@example.test",
  });
  vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
  try {
    await appendPiMessages(ctx.db, run.id, [
      { role: "member", text: "first" },
      { role: "pi", text: "second" },
    ]);
    await appendPiMessages(ctx.db, run.id, [{ role: "member", text: "third" }]);
    const messages = await readPiMessages(ctx.db, run.id);
    expect(messages.map((message) => message.text)).toEqual([
      "first",
      "second",
      "third",
    ]);
  } finally {
    vi.useRealTimers();
  }
});
