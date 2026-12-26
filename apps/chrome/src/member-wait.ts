/**
 * Runs that wait for the member at a site's sign-in or bot check. The tab says
 * what is needed, one desktop notice points there, and the Run goes on once
 * that tab is past the page. The worker sleeps through most of a wait, so all
 * of it is in `chrome.storage.session`.
 */
import { cubby, isHttpsUrl, type RunStatusResponse } from "./api.ts";
import { isCubbyOrigin } from "./config-sync.ts";
import { siteOf } from "./deny-list.ts";
import { erase, leaveNote } from "./page-overlay.ts";
import {
  isActiveGrant,
  MEMBER_WAITS,
  readState,
  type Connection,
} from "./state.ts";

/** As long as Cubby keeps a question open. */
const WAIT_MS = 30 * 60_000;
const NOTICE = "member-wait:";
const NEEDED = {
  sign_in: "Sign in and Cubby will continue",
  captcha: "Complete the check and Cubby will continue",
};

export type MemberWait = {
  run: string;
  grantId: string;
  /** The page the Run could not get to. */
  url: string;
  tabId: number;
  until: number;
  /** Set once the Run asks. Until then it may still go on without them. */
  ask?: { interventionId: string; taskId: string; kind: keyof typeof NEEDED };
  /** The tab is past the page, so the question has its answer. */
  passed?: boolean;
};
type AskingWait = MemberWait & Required<Pick<MemberWait, "ask">>;

const asking = (waits: MemberWait[] = []) =>
  waits.filter((wait): wait is AskingWait => !!wait.ask);
const sameSite = (left: string, right: string) =>
  siteOf(left) === siteOf(right);

async function readWaits() {
  const stored = await chrome.storage.session.get(MEMBER_WAITS);
  return (stored[MEMBER_WAITS] ?? []) as MemberWait[];
}

const changeWaits = (
  change: (waits: MemberWait[]) => MemberWait[] | Promise<MemberWait[]>,
) =>
  navigator.locks.request(MEMBER_WAITS, async () => {
    const waits = await change(await readWaits());
    await chrome.storage.session.set({ [MEMBER_WAITS]: waits });
  });

const runPath = (run: string) => `runs/${encodeURIComponent(run)}`;

export const readRun = (
  connection: Connection,
  run: string,
  expectedGrantId: string,
) =>
  cubby<RunStatusResponse>(connection, runPath(run), { expectedGrantId }).catch(
    () => null,
  );

/** A Run met a page that only the member can get past. */
export const mayWait = (wait: Omit<MemberWait, "until">) =>
  changeWaits((waits) => [
    ...waits.filter(({ run }) => run !== wait.run),
    { ...wait, until: Date.now() + WAIT_MS },
  ]);

/** `run` has its answer, or goes on without one. */
export const endWait = (run: string) =>
  changeWaits((waits) => waits.filter((wait) => wait.run !== run || !wait.ask));

/** The tab where a question about the site of `url` waits. */
export const waitingTab = async (url: string) =>
  asking(await readWaits()).find((wait) => sameSite(wait.url, url))?.tabId;

/** The member goes on with the site of `url` in `tabId`, a new tab. */
export const moveWaits = (url: string, tabId: number) =>
  changeWaits((waits) =>
    waits.map((wait) => (sameSite(wait.url, url) ? { ...wait, tabId } : wait)),
  );

/** The wait as Cubby has it now, or null once it is over. */
async function advance(wait: MemberWait): Promise<MemberWait | null> {
  const state = await readState();
  const { connection } = state;
  const { run, grantId } = wait;
  if (
    Date.now() > wait.until ||
    !connection ||
    !isActiveGrant(state, null, grantId)
  )
    return null;
  const read = state.paused ? null : await readRun(connection, run, grantId);
  if (!read?.ok) return wait;
  const asked = read.body.pendingIntervention;
  let { ask, until } = wait;
  if (
    read.body.status !== "running" ||
    (ask && ask.interventionId !== asked?.interventionId)
  )
    return null;
  if (
    !ask &&
    (asked?.kind === "sign_in" || asked?.kind === "captcha") &&
    sameSite(asked.openUrl ?? wait.url, wait.url)
  ) {
    const { interventionId, taskId, kind } = asked;
    if (interventionId && taskId) ask = { interventionId, taskId, kind };
    until = Date.now() + WAIT_MS;
  }
  if (!ask) return wait;
  const { kind: _kind, ...question } = ask;
  const sent =
    wait.passed &&
    (await cubby(connection, `${runPath(run)}/intervention`, {
      method: "POST",
      body: { ...question, action: "continue" },
      expectedGrantId: grantId,
    }).catch(() => null));
  return sent && sent.ok ? null : { ...wait, ask, until };
}

/** Asks Cubby about each waiting Run. True when it told one to go on. */
export async function checkWaits() {
  let answered = false;
  await changeWaits(async (waits) => {
    const next = await Promise.all(waits.map(advance));
    answered = waits.some((wait, index) => wait.passed && !next[index]);
    return next.filter((wait) => wait !== null);
  });
  return answered;
}

/** The page at `url` in `tabId` asks for no sign-in and no check. */
export async function passWaits(tabId: number, url: string) {
  const here = (wait: MemberWait) =>
    wait.tabId === tabId && sameSite(wait.url, url);
  if (!(await readWaits()).some(here)) return false;
  await changeWaits((waits) =>
    waits.map((wait) => ({ ...wait, passed: wait.passed || here(wait) })),
  );
  return checkWaits();
}

/**
 * The page a wait may write on. Unlike the reading overlay that may be a
 * sign-in page, but only in the wait's own tab and on its own site.
 */
async function waitPage(wait: MemberWait) {
  const tab = await chrome.tabs.get(wait.tabId).catch(() => null);
  const { connection } = await readState();
  return !tab?.incognito &&
    isHttpsUrl(tab?.url) &&
    sameSite(tab.url, wait.url) &&
    !isCubbyOrigin(tab.url, connection)
    ? tab.url
    : null;
}

/** Says in `tabId` what its Run waits for. It reads nothing there. */
export async function showWait(tabId: number) {
  const wait = asking(await readWaits()).find((each) => each.tabId === tabId);
  const url = wait && (await waitPage(wait));
  const ttlMs = (wait?.until ?? 0) - Date.now();
  if (url) await leaveNote(tabId, url, { says: NEEDED[wait.ask.kind], ttlMs });
}

/** Follows the stored waits, so a notice ends however its wait did. */
export const onWaitsChanged = (before?: MemberWait[], after?: MemberWait[]) =>
  navigator.locks.request("member-wait-notices", async () => {
    const [old, now] = [asking(before), asking(after)];
    const inTab = (waits: MemberWait[], { tabId }: MemberWait) =>
      waits.some((wait) => wait.tabId === tabId);
    for (const wait of old) {
      if (inTab(now, wait)) continue;
      await chrome.notifications?.clear(NOTICE + wait.tabId);
      if (await waitPage(wait)) await erase(wait.tabId);
    }
    for (const [index, wait] of now.entries()) {
      // Runs that wait in one tab share its notice.
      if (inTab([...old, ...now.slice(0, index)], wait)) continue;
      await showWait(wait.tabId);
      if (old.some(({ run }) => run === wait.run)) continue;
      await chrome.notifications?.create(NOTICE + wait.tabId, {
        type: "basic",
        iconUrl: "icon.png",
        title: `${siteOf(wait.url)} needs you first`,
        message: NEEDED[wait.ask.kind],
      });
    }
  });

/** The page a pressed notice is about. */
export async function pressedNotice(notice: string) {
  await chrome.notifications?.clear(notice);
  return asking(await readWaits()).find(
    (wait) => NOTICE + wait.tabId === notice,
  )?.url;
}
