import type { RunId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import { runAfterCommit } from "~/server/db/helpers/core";
import {
  admitRunNotice,
  RUN_QUESTIONS_KEY_PREFIX,
  SIGN_IN_KEY_PREFIX,
} from "~/server/generic/push/repo/admission";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { readSignInWait } from "../repo/sign-in-wait";

const log = createLogger("tell-member");

type Asked = Parameters<typeof admitRunNotice>[2];

async function tellAt(
  db: Database,
  about: Parameters<typeof admitRunNotice>[1],
  asked: Asked,
  at: number,
) {
  if (!(await admitRunNotice(db, about, asked, new Date(at)))) return;
  await runAfterCommit(db, async () => {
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
 * a minute after it stopped there. The Run has ended either way. */
export async function tellSignIn(db: Database, runId: RunId) {
  try {
    const wait = await readSignInWait(db, runId);
    if (!wait) return;
    const { memberPartyId, stoppedAt } = wait;
    await tellAt(
      db,
      SIGN_IN_KEY_PREFIX,
      { runId, memberPartyId },
      Math.max(Date.now(), (stoppedAt?.getTime() ?? 0) + 60_000),
    );
  } catch (error) {
    log.error("sign-in notice failed", { runId, error });
  }
}
