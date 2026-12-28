import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import {
  admitRunNotice,
  RUN_QUESTIONS_KEY_PREFIX,
  SIGN_IN_KEY_PREFIX,
} from "~/server/generic/push/repo/admission";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { readSignInWait } from "../repo/sign-in-wait";

type Asked = Parameters<typeof admitRunNotice>[2];

async function tellAt(
  tx: Database,
  about: Parameters<typeof admitRunNotice>[1],
  asked: Asked,
  at: number,
) {
  if (!(await admitRunNotice(tx, about, asked, new Date(at)))) return;
  await runAfterCommit(tx, async () => {
    await enqueueBackgroundJob(
      { version: BACKGROUND_JOB_MESSAGE_VERSION, kind: "push_deliver" },
      // A little after it is due.
      { delaySeconds: Math.max(0, Math.ceil((at - Date.now()) / 1000)) + 5 },
    );
  });
}

/** Tell the member of a Run what it asked, once it had time to ask the rest. */
export const tellQuestions = (tx: Database, asked: Asked) =>
  tellAt(tx, RUN_QUESTIONS_KEY_PREFIX, asked, Date.now() + 2 * 60_000);

/** Ask the member of a Run that ended at a sign-in or bot check to get past it,
 * a minute after it stopped there. */
export async function tellSignIn(tx: Database, runId: RunId) {
  const wait = await readSignInWait(tx, runId);
  if (!wait) return;
  const due = (wait.stoppedAt?.getTime() ?? 0) + 60_000;
  const { memberPartyId } = wait;
  await tellAt(
    tx,
    SIGN_IN_KEY_PREFIX,
    { runId, memberPartyId },
    Math.max(Date.now(), due),
  );
}
