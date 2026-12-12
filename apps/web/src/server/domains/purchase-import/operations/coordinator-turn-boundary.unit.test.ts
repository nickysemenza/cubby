import { expect, it } from "vite-plus/test";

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
  turns.stopSendingAt(Date.now());
  expect(first.signal.aborted).toBe(false);
  expect(memberCancel.signal.aborted).toBe(false);
  expect(sends).toBe(1);

  answer.resolve();
  await Promise.resolve();
  expect(turns.parked).toEqual({ state: "checkpoint" });
  expect(first.signal.aborted).toBe(true);
  expect(sends).toBe(1);

  turns.finishPage(first);
  turns.stopSendingAt(Infinity);
  turns.startPage();
  turns.resume();
  await run;
  expect(sends).toBe(2);
});

it("rejects a suspended turn when a member aborts it", async () => {
  const turns = new CoordinatorTurnBoundary();
  turns.startPage();
  const memberCancel = new AbortController();
  turns.stopSendingAt(Date.now());
  const pending = turns.beforeTurn(memberCancel.signal, false);
  memberCancel.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(turns.parked).toBeUndefined();
});
