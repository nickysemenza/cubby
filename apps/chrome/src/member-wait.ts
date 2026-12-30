/**
 * Runs that need the member at a site's sign-in or bot check. The tab says
 * what is needed, one desktop notice points there, and Cubby goes on once the
 * member is past the page: in the same Run, or in a new one if that has ended.
 * The worker sleeps through most of a wait, so all of it is in
 * `chrome.storage.session`.
 */
import { cubby, isHttpsUrl, type RunStatusResponse } from "./api.ts";
import { isCubbyOrigin } from "./config-sync.ts";
import { siteOf } from "./deny-list.ts";
import { erase, flashDone, leaveNote, runContext } from "./page-overlay.ts";
import { syncPresence } from "./tab-presence.ts";
import {
  isActiveGrant,
  MEMBER_WAITS,
  NOTICED,
  readState,
  writeInOrder,
  type Connection,
} from "./state.ts";

/** As long as Cubby goes on after a Run that ended there. */
const WAIT_MS = 24 * 60 * 60_000;
const NOTICE = "member-wait:";
const CHECK = "member-wait-check";
const NEEDED = {
  sign_in: "Sign in and Cubby will continue",
  captcha: "Complete the check and Cubby will continue",
};
const PASSED = {
  sign_in: "Signed in — Cubby is continuing",
  captcha: "Check complete — Cubby is continuing",
};

export type MemberWait = {
  run: string;
  grantId: string;
  /** The page the Run could not get to. */
  url: string;
  tabId: number;
  until: number;
  /** What alone shows that it is over: orders, for a site that answered with
   * its homepage, or this tab, for a bot check. */
  only?: "orders" | "tab";
  /** Product research shares one optional notice for this store and grant. */
  productResearch?: true;
  why?: string;
  /** Set once the Run asks. Until then it may still go on without them. */
  ask?: { interventionId: string; taskId: string; kind: keyof typeof NEEDED };
  /** The tab is past the page, so the question has its answer. */
  passed?: boolean;
};
type AskingWait = MemberWait & Required<Pick<MemberWait, "ask">>;

const asking = (waits: MemberWait[] = []) =>
  waits.filter((wait): wait is AskingWait => !!wait.ask && !wait.passed);
const sameSite = (left: string, right: string) =>
  siteOf(left) === siteOf(right);

const readList = async <T>(key: string) =>
  ((await chrome.storage.session.get(key))[key] ?? []) as T[];
const readWaits = () => readList<MemberWait>(MEMBER_WAITS);

/** In order with a sign-out, so it cannot bring back what that removed. */
const changeWaits = (change: (waits: MemberWait[]) => MemberWait[]) =>
  writeInOrder(async () => {
    const waits = change(await readWaits());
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

/** The member answered `run` in Capture. */
export const endWait = (run: string) =>
  changeWaits((waits) => waits.filter((wait) => wait.run !== run));

/** The tab where a question about the site of `url` waits. */
export async function waitingTab(url: string) {
  const waits = asking(await readWaits());
  const wait = waits.find((each) => sameSite(each.url, url));
  return wait && (await waitPage(wait)) ? wait.tabId : undefined;
}

/** An explicit handoff may focus the existing challenge, never navigate a member tab. */
export async function matchingResearchTab(grantId: string, urls: string[]) {
  const matches = (await readWaits()).filter(
    (wait) =>
      wait.grantId === grantId &&
      wait.productResearch &&
      !wait.passed &&
      wait.until > Date.now() &&
      urls.includes(wait.url),
  );
  const [wait] = matches;
  if (!wait || matches.length !== 1) return;
  const url = await waitPage(wait);
  if (url && urls.includes(url)) return wait.tabId;
}

/** The member goes on with the site of `url` in `tabId`, a new tab. */
export const moveWaits = (url: string, tabId: number) =>
  changeWaits((waits) =>
    waits.map((wait) => (sameSite(wait.url, url) ? { ...wait, tabId } : wait)),
  );

/** What Cubby says is new about the wait, or null once it is over. */
async function advance(wait: MemberWait): Promise<Partial<MemberWait> | null> {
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
  if (read?.status === 404) return null;
  if (!read?.ok) return {};
  let { ask, until } = wait;
  const asked = read.body.pendingIntervention;
  // A Run that stops waiting says what it still needs once it has ended.
  if (!asked) return read.body.status === "running" ? { ask: undefined } : null;
  if (ask?.interventionId !== asked.interventionId) ask = undefined;
  if (
    !ask &&
    (asked.kind === "sign_in" || asked.kind === "captcha") &&
    sameSite(asked.openUrl ?? wait.url, wait.url)
  ) {
    const { interventionId, taskId, kind } = asked;
    if (interventionId && taskId) ask = { interventionId, taskId, kind };
    until = Date.now() + WAIT_MS;
  }
  if (!ask) return { ask };
  const { kind: _kind, ...question } = ask;
  const sent =
    wait.passed &&
    (await cubby(connection, `${runPath(run)}/intervention`, {
      method: "POST",
      body: { ...question, action: "continue" },
      expectedGrantId: grantId,
    }).catch(() => null));
  return sent && sent.ok ? null : { ask, until };
}

/**
 * Asks Cubby about each waiting Run. True when it told one to go on. One check
 * at a time, so no question gets two answers. Only `inTurn` waits for another.
 */
export const checkWaits = (inTurn = false) =>
  navigator.locks.request(CHECK, { ifAvailable: !inTurn }, async (lock) => {
    const check = async (wait: MemberWait) => {
      const news = await advance(wait);
      await changeWaits((waits) =>
        waits.flatMap((now) => {
          if (now.run !== wait.run || now.until !== wait.until) return now;
          return news ? { ...now, ...news } : [];
        }),
      );
      return !news && wait.passed;
    };
    const waits = lock ? await readWaits() : [];
    return (await Promise.all(waits.map(check))).some(Boolean);
  });

/** The page at `url` in `tabId` asks for no sign-in and no check. Orders show
 * a sign-in in any tab. */
export async function passWaits(tabId: number, url: string, orders = false) {
  const here = (wait: MemberWait) =>
    sameSite(wait.url, url) &&
    ((orders && wait.only !== "tab") ||
      (wait.tabId === tabId && wait.only !== "orders"));
  if (!(await readWaits()).some(here)) return false;
  await changeWaits((waits) =>
    waits.map((wait) => ({ ...wait, passed: wait.passed || here(wait) })),
  );
  return checkWaits(true);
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
  const state = await readState();
  if (state.paused || !state.connection) return;
  const wait = asking(await readWaits()).find((each) => each.tabId === tabId);
  if (!wait || !isActiveGrant(state, null, wait.grantId)) return;
  const url = await waitPage(wait);
  const ttlMs = wait.until - Date.now();
  if (url)
    await leaveNote(tabId, url, {
      context: runContext(
        state.connection.origin,
        wait.run,
        wait.why ?? "Checking your store records",
      ),
      says: NEEDED[wait.ask.kind],
      ttlMs,
      tone: "waiting",
      favicon: "waiting",
    });
}

/** Notices follow the stored waits, and never wait for a page: it may hang. */
export const onWaitsChanged = (before?: MemberWait[], after?: MemberWait[]) =>
  navigator.locks.request("member-wait-notices", async () => {
    const [old, now] = [asking(before), asking(after)];
    const state = await readState();
    const inTab = (waits: MemberWait[], { tabId }: MemberWait) =>
      waits.some((wait) => wait.tabId === tabId);
    const wasPassed = (wait: AskingWait) =>
      (after ?? []).some((next) => next.run === wait.run && next.passed);
    for (const wait of old) {
      if (inTab(now, wait)) continue;
      await chrome.notifications?.clear(NOTICE + wait.tabId);
      const url = await waitPage(wait);
      if (!url) continue;
      if (!state.paused && wasPassed(wait)) {
        void flashDone(wait.tabId, url, PASSED[wait.ask.kind]);
      } else {
        void erase(wait.tabId);
      }
    }
    for (const [index, wait] of now.entries()) {
      // Runs that wait in one tab share its notice.
      if (inTab(now.slice(0, index), wait)) continue;
      const previous = old.find((item) => item.tabId === wait.tabId);
      if (previous?.run !== wait.run || previous.ask.kind !== wait.ask.kind)
        void showWait(wait.tabId).catch(() => {});
      if (previous) continue;
      const first = wait.productResearch ? wait.grantId : wait.run;
      const about = `${first} ${siteOf(wait.url)}`;
      const noticed = await readList<string>(NOTICED);
      if (!chrome.notifications || noticed.includes(about)) continue;
      await chrome.storage.session.set({ [NOTICED]: [...noticed, about] });
      await chrome.notifications.create(NOTICE + wait.tabId, {
        type: "basic",
        iconUrl: "icon.png",
        title: `${siteOf(wait.url).replace(/\/$/u, "")} needs you first`,
        message: NEEDED[wait.ask.kind],
      });
    }
    void syncPresence().catch(() => {});
  });

/** The page a pressed notice is about. */
export async function pressedNotice(notice: string) {
  await chrome.notifications?.clear(notice);
  return asking(await readWaits()).find(
    (wait) => NOTICE + wait.tabId === notice,
  )?.url;
}
