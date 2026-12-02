import { expect, it } from "vitest";

import { CoordinatorTurnBoundary } from "./coordinator-turn-boundary";

it("finishes a live model call before yielding at its next turn boundary", async () => {
  const turns = new CoordinatorTurnBoundary();
  const first = turns.startPage();
  const memberCancel = new AbortController();
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  let sends = 0;

  const run = (async () => {
    await turns.beforeTurn(memberCancel.signal, false);
    sends++;
    sent.resolve();
    await answer.promise;
    await turns.beforeTurn(memberCancel.signal, false);
    sends++;
  })();

  await sent.promise;
  turns.requestCheckpoint(first);
  expect(first.signal.aborted).toBe(false);
  expect(memberCancel.signal.aborted).toBe(false);
  expect(sends).toBe(1);

  answer.resolve();
  await Promise.resolve();
  expect(turns.parked).toEqual({ state: "checkpoint" });
  expect(first.signal.aborted).toBe(true);
  expect(sends).toBe(1);

  turns.finishPage(first);
  turns.startPage();
  turns.resume();
  await run;
  expect(sends).toBe(2);
});

it("rejects a suspended turn when a member aborts it", async () => {
  const turns = new CoordinatorTurnBoundary();
  const page = turns.startPage();
  const memberCancel = new AbortController();
  turns.requestCheckpoint(page);
  const pending = turns.beforeTurn(memberCancel.signal, false);
  memberCancel.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(turns.parked).toBeUndefined();
});
