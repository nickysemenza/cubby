/**
 * Capture's popup and side panel: one answer about the current page.
 *
 * Both surfaces say what Cubby knows, show a few facts, offer at most one next
 * step and link to the record. The side panel adds what Cubby did and earlier
 * activity. Settings live in `settings.ts`, one button away.
 */
import type {
  ClipDestination,
  ClipIntent,
  PageContext,
  QuickActionRequest,
  QuickActionResponse,
  RunInterventionResponse,
  RunStatusResponse,
  SearchResponse,
  Stage,
} from "./api.ts";
import { clipSummary, cubby, isHttpsUrl, isPendingOrderClip } from "./api.ts";
import {
  ALLOW_LOCAL_ORIGINS,
  BROWSER_TARGET,
  CAPTURE_ORIGINS,
} from "./capture-origins.ts";
import { clipRunScope, type ClipResult, type ClipTargets } from "./clip.ts";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  TAB_WORK_PREFIX,
  tabWorkKey,
  type DocumentTabWork,
} from "./background-tab-work.ts";
import {
  carrierEligibility,
  isDenied,
  isKnownUrlOffline,
  syncConfig,
} from "./config-sync.ts";
import { displayDomain } from "./deny-list.ts";
import type { PageKind } from "./inspect.ts";
import {
  contextRequest,
  sendToWorker,
  type Detected,
  type WorkerStepMessage,
} from "./messages.ts";
import { beginStep, beginSteps, endSteps } from "./progress.ts";
import {
  changePause,
  initSettings,
  refreshUpdaterStatus,
  renderAccess,
  renderConnectionSettings,
  renderEvidenceControls,
} from "./settings.ts";
import {
  ensureDefaultConnection,
  isActiveGrant,
  readSession,
  readState,
  type ActivityRecord,
  type Connection,
  type ExtensionState,
  type SessionState,
  SIGN_IN_TAB,
} from "./state.ts";
import {
  button,
  byId,
  connectionKeyOf,
  count,
  currentTab,
  element,
  link,
  money,
  shortDate,
  showError,
} from "./ui.ts";

const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  document.documentElement.dataset["theme"] = systemTheme.matches
    ? "dark"
    : "light";
}
applyTheme();
systemTheme.addEventListener("change", applyTheme);

const isSidePanel =
  new URLSearchParams(window.location.search).get("surface") === "sidepanel";
document.body.dataset["surface"] = isSidePanel ? "sidepanel" : "popup";

type SidePanelApi = {
  open?: (opts: { windowId: number }) => Promise<void>;
};
const sidePanel = (chrome as unknown as { sidePanel?: SidePanelApi }).sidePanel;
let sidePanelOpen = isSidePanel;
const canOpenSidePanel = () => Boolean(sidePanel?.open) && !sidePanelOpen;

async function refreshSidePanelOpen(windowId?: number) {
  if (isSidePanel || typeof chrome.runtime.getContexts !== "function") return;
  const contexts = await chrome.runtime
    .getContexts({
      contextTypes: ["SIDE_PANEL"],
      ...(windowId !== undefined ? { windowIds: [windowId] } : {}),
    })
    .catch(() => []);
  sidePanelOpen = contexts.length > 0;
}

let ownWindowId: number | undefined;
void chrome.windows?.getCurrent().then(({ id }) => {
  ownWindowId = id;
});

/** Opens Chrome's side panel. Chrome requires this inside the click itself. */
function openSidePanel() {
  if (ownWindowId === undefined || !sidePanel?.open) return;
  void sidePanel
    .open({ windowId: ownWindowId })
    .then(() => {
      sidePanelOpen = true;
      return render();
    })
    .catch(() => showError("Use Chrome’s side panel menu to open Cubby."));
}

let settingsOpen = false;
function showSettings(open: boolean) {
  settingsOpen = open;
  renderView();
  byId(open ? "close-settings" : "open-settings").focus();
}
/** Recent activity sits beside the answer in the panel, in settings elsewhere. */
function renderView() {
  byId("page-view").hidden = settingsOpen;
  byId("settings").hidden = !settingsOpen;
  byId("open-settings").hidden = settingsOpen;
  byId("history").hidden = !connKey || settingsOpen === isSidePanel;
  byId("open-panel").hidden = !canOpenSidePanel();
}

type ContextState =
  | "idle"
  | "deferred"
  | "loading"
  | "matched"
  | "unmatched"
  | "failed"
  | "account_changed";

type PageInfo = {
  tab: chrome.tabs.Tab;
  url: string;
  connKey: string | null;
  grantId: string | null;
  denied: boolean;
  detected: Detected | null;
  clipScope?: string | null;
  context: PageContext | null;
  contextState: ContextState;
  /** The slower look for the same thing under another name; true once done. */
  similar?: Promise<boolean> | null;
  similarPending?: boolean;
};

let page: PageInfo | null = null;
let pageRevision = 0;
let localPage: {
  url: string;
  known: boolean;
  denied: boolean;
  connKey: string;
} | null = null;

async function readLocalPage(
  state: ExtensionState,
  tab: chrome.tabs.Tab | null,
) {
  const url = tab?.url;
  const connKey = connectionKeyOf(
    state.connection,
    state.config?.config.grant.id,
  );
  if (
    !connKey ||
    !url ||
    !isHttpsUrl(url) ||
    new URL(url).origin === state.connection?.origin
  )
    return null;
  const denied = isDenied(url, state);
  return {
    url,
    known:
      !denied &&
      !state.paused &&
      (await isKnownUrlOffline(state.config?.config, url)),
    denied,
    connKey,
  };
}
function hasContextMatch(context: PageContext | null): boolean {
  return Boolean(
    context?.purchase ||
    context?.product ||
    context?.recipe ||
    context?.fuzzyProduct ||
    context?.fuzzyRecipe ||
    context?.orderStatus === "held" ||
    context?.orderListDiff,
  );
}

async function resolveLoadPageTab(pinnedTab?: {
  id: number;
  url: string;
  rev: number;
}): Promise<chrome.tabs.Tab | null> {
  if (!pinnedTab) return currentTab();
  if (pinnedTab.rev !== pageRevision) return null;
  const tab = await chrome.tabs.get(pinnedTab.id).catch(() => null);
  if (
    pinnedTab.rev !== pageRevision ||
    !tab?.active ||
    tab.id !== pinnedTab.id ||
    tab.url !== pinnedTab.url
  ) {
    return null;
  }
  return tab;
}

function detectedClipScope(grantId: string | null, detected: Detected) {
  return grantId && detected.kind !== "order_list"
    ? clipRunScope(grantId, detected.pageUrl, detected.orderId)
    : Promise.resolve(null);
}

/** Reads the current page, with explicit revision-guarded context states. */
async function loadPage(
  state: ExtensionState,
  options: {
    mode?: "active" | "known_only";
    pinnedTab?: { id: number; url: string; rev: number };
  } = {},
) {
  const mode = options.mode ?? "active";
  const pinnedTab = options.pinnedTab;
  const tab = await resolveLoadPageTab(pinnedTab);
  if (pinnedTab && !tab) return;
  const { connection } = state;
  const url = tab?.url ?? "";
  if (
    !tab ||
    tab.id === undefined ||
    !connection ||
    connection.refusedAt ||
    connection.signedOut ||
    !state.config ||
    !/^https?:/u.test(url) ||
    new URL(url).origin === connection.origin
  ) {
    if (isSidePanel && !pinnedTab) {
      page = null;
      await render();
    }
    return;
  }
  void refreshSidePanelOpen(tab.windowId);
  const denied = isDenied(url, state);
  const rev = ++pageRevision;
  const grantId = state.config?.config.grant.id ?? null;
  const connKey = connectionKeyOf(connection, grantId);
  const hint = await readLocalPage(state, tab);
  if (rev !== pageRevision) return;
  localPage = hint;
  const allowAutoContext = mode === "active" || Boolean(hint?.known);
  const samePage =
    page?.tab.id === tab.id && page.url === url && page.connKey === connKey;
  const info: PageInfo = {
    tab,
    url,
    connKey,
    grantId,
    denied,
    detected: null,
    context: samePage ? page!.context : null,
    contextState:
      !allowAutoContext && !denied && !state.paused ? "deferred" : "idle",
  };
  page = info;
  await render();
  if (rev !== pageRevision || denied || state.paused || !allowAutoContext)
    return;
  const detected = await sendToWorker<Detected | null>({
    type: "detect",
    tabId: tab.id,
  }).catch(() => null);
  // A page that moved on while it loaded is a new page to check.
  if (rev === pageRevision && !isSidePanel && (await currentTab())?.url !== url)
    return start(true);
  if (rev !== pageRevision) return;
  if (
    mode === "known_only" &&
    detected &&
    detected.pageUrl !== url &&
    !(await isKnownUrlOffline(state.config?.config, detected.pageUrl))
  ) {
    if (rev !== pageRevision) return;
    info.contextState = "deferred";
    await render();
    return;
  }
  info.detected = detected;
  if (!detected || detected.challenge) {
    info.context = null;
    info.contextState = "unmatched";
    await render();
    return;
  }
  info.clipScope = await detectedClipScope(grantId, detected);
  if (rev !== pageRevision) return;
  info.contextState = "loading";
  await render();
  beginStep("lookup");
  await loadContext(info, rev);
  if (rev !== pageRevision) return;
  await render();
  if (refreshWhenLoaded) await refreshCurrentPageAfterMutation();
}

/**
 * This browser's state, while `info` is still the open page of the same
 * account. Checked again after every request, before its answer is used.
 */
async function stateFor(info: PageInfo, rev: number) {
  const state = await readState();
  const { connection, config } = state;
  const grantId = config?.config.grant.id ?? null;
  const tab = await chrome.tabs.get(info.tab.id!).catch(() => null);
  return rev === pageRevision &&
    tab?.url === info.url &&
    !state.paused &&
    connection &&
    !connection.refusedAt &&
    !connection.signedOut &&
    connectionKeyOf(connection, grantId) === info.connKey
    ? { ...state, connection, grantId }
    : null;
}

/** Asks Cubby what it knows about the detected page. */
async function loadContext(info: PageInfo, rev = pageRevision) {
  const state = await stateFor(info, rev);
  if (!state) return;
  const { detected } = info;
  if (
    !detected ||
    detected.challenge ||
    !isHttpsUrl(detected.pageUrl) ||
    isDenied(detected.pageUrl, state)
  ) {
    info.contextState = "unmatched";
    return;
  }
  const ask = (match: "exact" | "similar") =>
    cubby<PageContext>(state.connection, "context", {
      body: { ...contextRequest(detected), match },
      expectedGrantId: state.grantId,
    }).catch(() => null);
  info.similar = null;
  info.similarPending = false;
  const response = await ask("exact");
  if (!(await stateFor(info, rev))) return;
  if (response?.ok) {
    const { body } = response;
    info.context = body;
    info.contextState = hasContextMatch(body) ? "matched" : "unmatched";
    const hit = body.purchase ?? body.product ?? body.recipe;
    if (hit)
      void sendToWorker({
        type: "set-tab-badge",
        tabId: info.tab.id!,
        title: `In Cubby · ${hit.shortcode}`,
      }).catch(() => {});
    if (body.similar === "pending") {
      info.similarPending = true;
      beginSteps();
      beginStep("similar");
      const similar = ask("similar").then(async (found) => {
        if (info.similar !== similar || !(await stateFor(info, rev)))
          return false;
        info.similarPending = false;
        if (found?.ok) {
          const { fuzzyProduct, fuzzyRecipe } = found.body;
          info.context = { ...body, fuzzyProduct, fuzzyRecipe };
          if (hasContextMatch(info.context)) info.contextState = "matched";
        }
        if (!busy) endSteps(true);
        void render();
        return found?.ok === true && found.body.similar === "checked";
      });
      info.similar = similar;
    }
  } else if (response?.status === 409) {
    // The settings on their way may already name the new account.
    await syncing;
    info.context = null;
    info.contextState = "account_changed";
  } else {
    info.contextState = "failed";
  }
}

/** A Run ended while this page was still being checked; check it once more. */
let refreshWhenLoaded = false;

/** Reads the open page again after Cubby changed its record. */
async function refreshCurrentPageAfterMutation() {
  refreshWhenLoaded = page?.contextState === "loading";
  // Never auto-transmit an unconfirmed/deferred tab or a tab the member
  // switched to after the last explicit context check.
  if (
    !page ||
    page.denied ||
    page.tab.id === undefined ||
    (page.contextState !== "matched" && page.contextState !== "unmatched")
  ) {
    return;
  }
  await readAgain(page);
}

/** Reads `info`'s page again, for the account that asked and no other. */
async function readAgain(info: PageInfo, rev = pageRevision) {
  const state = await stateFor(info, rev);
  if (state)
    await loadPage(state, {
      pinnedTab: { id: info.tab.id!, url: info.url, rev },
    });
}

const runStatuses = new Map<string, RunStatusResponse>();
/** Runs this view has seen working, so it refreshes the page once each ends. */
const watchedRuns = new Set<string>();
let runPollFailures = 0;
let runPollTimer: ReturnType<typeof setTimeout> | null = null;

type ActiveRun = SessionState["activeRuns"][number];
const runEnded = (run: ActiveRun) => {
  const status = runStatuses.get(run.runShortcode);
  return status ? status.status !== "running" : Boolean(run.terminal);
};

/** Reads each Run until this view has seen how it ended. */
async function pollRuns() {
  if (runPollTimer !== null) clearTimeout(runPollTimer);
  runPollTimer = null;
  const key = connKey;
  const expectedGrantId = grantId;
  const { activeRuns } = await readSession();
  if (!expectedGrantId || key !== connKey) return;
  const codes = new Set(activeRuns.map((run) => run.runShortcode));
  for (const code of runStatuses.keys())
    if (!codes.has(code)) runStatuses.delete(code);
  for (const run of activeRuns)
    if (!run.terminal) watchedRuns.add(run.runShortcode);
  const pending = activeRuns.filter(
    ({ runShortcode }) =>
      (runStatuses.get(runShortcode)?.status ?? "running") === "running",
  );
  const results = await Promise.all(
    pending.map(({ runShortcode }) =>
      sendToWorker<RunStatusResponse | null>({
        type: "run-status",
        runShortcode,
        expectedGrantId,
      }).catch(() => null),
    ),
  );
  if (key !== connKey) return;
  let running = false;
  let failed = false;
  let changed = false;
  for (const [index, status] of results.entries()) {
    if (!status) {
      failed ||= !pending[index]!.terminal;
      continue;
    }
    const code = status.runShortcode;
    // Cubby can save part of its work before it stops to ask.
    changed ||=
      Boolean(status.pendingIntervention) &&
      !runStatuses.get(code)?.pendingIntervention;
    runStatuses.set(code, status);
    if (status.status === "running") running = true;
    else changed = watchedRuns.delete(code) || changed;
  }
  runPollFailures = !running && failed ? runPollFailures + 1 : 0;
  await render();
  if (key !== connKey) return;
  if (changed) void refreshCurrentPageAfterMutation();
  if (runPollTimer !== null || (!running && !failed) || runPollFailures > 5)
    return;
  runPollTimer = setTimeout(
    () => void pollRuns(),
    Math.min(15_000, 2_500 * 2 ** Math.max(0, runPollFailures - 1)),
  );
}

/** Ends a check's list, but not the room of a later look or a save. */
function endCheck() {
  if (!busy && !page?.similarPending) endSteps(Boolean(page?.similar));
  return render();
}

/** Forgets everything read for the previous account. */
function resetMemberCachesOnConnectionChange(currentConnKey: string | null) {
  busy = null;
  resetAction();
  questionKey = "";
  questionNote = null;
  moreKey = "";
  runStatuses.clear();
  watchedRuns.clear();
  runPollFailures = 0;
  if (runPollTimer !== null) clearTimeout(runPollTimer);
  runPollTimer = null;
  if (currentConnKey) void pollRuns();
  if (localPage && localPage.connKey !== currentConnKey) localPage = null;
  if (!currentConnKey || (page && page.connKey !== currentConnKey)) {
    ++pageRevision;
    page = null;
  }
}

let configSyncFailed = false;
let grantId: string | null = null;
let connKey: string | null = null;

function connectionStatusText(state: ExtensionState): string {
  const { connection } = state;
  if (!connection)
    return ALLOW_LOCAL_ORIGINS ? "Select a Cubby server" : "Not configured";
  if (connection.refusedAt)
    return "Disabled: " + (connection.refusal ?? "Disabled in Cubby");
  if (connection.signedOut) return "Sign in to Cubby";
  if (configSyncFailed) return "Cubby unavailable";
  if (!state.config) return "Checking…";
  return state.paused ? "Connected · Paused" : "Connected";
}

let evidenceControls = new AbortController();
let revision = 0;
async function render() {
  const version = ++revision;
  const [state, session] = await Promise.all([readState(), readSession()]);
  if (version !== revision) return;
  const { connection } = state;
  const config = state.config?.config ?? null;
  const usable = isActiveGrant(state, null) && Boolean(config);
  const ready = usable && !state.paused && !configSyncFailed;
  grantId = usable ? (config?.grant.id ?? null) : null;
  const nextConnKey = usable ? connectionKeyOf(connection, grantId) : null;
  if (nextConnKey !== connKey) {
    connKey = nextConnKey;
    resetMemberCachesOnConnectionChange(connKey);
  }
  const dot = byId("connection-dot");
  dot.classList.toggle("on", ready);
  dot.classList.toggle("warn", !ready);
  byId("connection-status").textContent = connectionStatusText(state);
  renderView();
  renderConnectionSettings(state);
  const question =
    ready && !page?.denied && !localPage?.denied ? questionRun(session) : null;
  paint(answerFor(state, session, question));
  renderQuestion(question);
  renderSteps(state, session);
  renderMore(state);
  renderBusy();
  renderRecent(state, session);
  evidenceControls.abort();
  evidenceControls = new AbortController();
  await Promise.all([
    renderWaiting(ready && !question && !page?.detected?.challenge, version),
    renderAccess(state),
    renderTabWork(state, grantId, () => version === revision),
    renderEvidenceControls(
      state,
      grantId,
      ready,
      () => version === revision,
      evidenceControls.signal,
    ),
  ]);
}

async function renderTabWork(
  state: ExtensionState,
  grant: string | null,
  current: () => boolean,
) {
  const section = byId("browser-work");
  section.hidden = true;
  if (!state.connection || !grant) return;
  const tab = await currentTab();
  if (
    tab?.id === undefined ||
    !tab.url ||
    tab.pendingUrl ||
    isDenied(tab.url, state)
  )
    return;
  const key = tabWorkKey(tab.id);
  const trace = (await chrome.storage.session.get(key))[key] as
    | DocumentTabWork
    | undefined;
  if (!trace || trace.grantId !== grant || !current()) return;
  if ((await sha256Hex(tab.url)) !== trace.locationHash) return;
  // Chrome proves the same main-frame document, even when a reload kept the URL.
  const [frame] = await chrome.scripting
    .executeScript({
      target: { tabId: tab.id, documentIds: [trace.documentId] },
      func: () => null,
    })
    .catch(() => []);
  const live = await currentTab();
  if (
    !current() ||
    !frame ||
    live?.id !== tab.id ||
    live.url !== tab.url ||
    live.pendingUrl
  )
    return;
  const origin = state.connection.origin;
  const actions = element("div", { className: "actions" });
  actions.append(
    link(
      new URL(`/runs/${encodeURIComponent(trace.run)}`, origin).href,
      "Open Run",
    ),
  );
  if (trace.target)
    actions.append(
      link(
        new URL(`/${encodeURIComponent(trace.target.shortcode)}`, origin).href,
        trace.target.label,
      ),
    );
  section.replaceChildren(
    element("strong", { text: trace.step }),
    element("span", { text: "You control this tab" }),
    actions,
  );
  if (trace.lastCarrierEventDay !== undefined)
    section.append(
      element("small", {
        text: `Last tracking event: ${shortDate(trace.lastCarrierEventDay) ?? "None recorded"}`,
      }),
    );
  if (trace.commandId) {
    const step = element("details");
    step.append(
      element("summary", { text: "Browser step ID" }),
      element("code", { text: trace.commandId }),
    );
    section.append(step);
  }
  section.hidden = false;
}

let waitingUrl = "";
/** A sign-in page Cubby left open, unless the answer already speaks for it. */
async function renderWaiting(wanted: boolean, version: number) {
  const except = isComplete(page?.context?.purchase) ? page!.url : null;
  const ask = { type: "waiting-site", except } as const;
  const site =
    wanted && (await sendToWorker<string | null>(ask).catch(() => null));
  if (version !== revision) return;
  byId("waiting").hidden = !site;
  if (!site) return;
  waitingUrl = site;
  byId("waiting-title").textContent = `${displayDomain(site)} needs you first`;
}
byId("waiting-open").addEventListener(
  "click",
  () => void sendToWorker({ type: "open-url-tab", url: waitingUrl }),
);

/** One button (a function) or link (an address) under the answer. */
type Action = {
  id: string;
  label: string;
  go: string | (() => void);
  primary?: boolean;
};
const primary = (id: string, label: string, go: Action["go"]): Action => ({
  id,
  label,
  go,
  primary: true,
});

type Answer = {
  title: string;
  detail?: string | null;
  facts?: (string | null | false | undefined | 0)[] | null;
  actions?: Action[];
  link?: { href: string; text: string } | null;
  note?: Note | null;
};

type Note = {
  text: string;
  problem?: boolean;
  link?: { href: string; text: string } | null;
};

let painted = "";
let paintedPage: PageInfo | null = null;
/** Draws the answer, only when it changed, without losing keyboard focus. */
function paint(answer: Answer) {
  const next = JSON.stringify([connKey, answer]);
  if (next === painted && paintedPage === page) return;
  painted = next;
  paintedPage = page;
  const box = byId("answer");
  const focused = box.contains(document.activeElement)
    ? document.activeElement?.id
    : null;
  const title = byId("answer-title");
  title.textContent = answer.title;
  const detail = byId("answer-detail");
  detail.textContent = answer.detail ?? "";
  detail.hidden = !answer.detail;
  const facts = (answer.facts ?? []).filter(Boolean);
  const list = byId("answer-facts");
  list.hidden = !facts.length;
  list.replaceChildren(
    ...facts.map((fact) => element("li", { text: fact as string })),
  );
  const actions = answer.actions ?? [];
  const row = byId("answer-actions");
  row.hidden = !actions.length;
  row.replaceChildren(
    ...actions.map(({ id, label, go, ...action }) => {
      const className = action.primary ? "primary" : "secondary";
      const node =
        typeof go === "string"
          ? link(go, label, `button ${className}`)
          : button(label, go, className);
      node.id = id;
      return node;
    }),
  );
  const open = byId<HTMLAnchorElement>("answer-link");
  open.hidden = !answer.link;
  open.textContent = answer.link?.text ?? "";
  if (answer.link) open.href = answer.link.href;
  const note = byId("answer-note");
  note.hidden = !answer.note;
  note.classList.toggle("problem", Boolean(answer.note?.problem));
  note.replaceChildren(answer.note?.text ?? "");
  if (answer.note?.link)
    note.append(" ", link(answer.note.link.href, answer.note.link.text));
  if (focused !== null)
    (document.getElementById(focused ?? "") ?? title).focus({
      preventScroll: true,
    });
}

const isRunning = (run: ActiveRun | undefined): run is ActiveRun =>
  run !== undefined && !runEnded(run);

/** The newest Run Cubby started for the record this page shows. */
function pageRun(session: SessionState): ActiveRun | undefined {
  const { purchase, product, vendorAccount } = page?.context ?? {};
  const record = purchase ?? product ?? (isOrderList() ? vendorAccount : null);
  const targetShortcode = record?.shortcode;
  const clipScope = isOrderList() ? null : (page?.clipScope ?? null);
  if (!targetShortcode && !clipScope) return undefined;
  return session.activeRuns.find(
    (run) =>
      (targetShortcode !== undefined &&
        run.targetShortcode === targetShortcode) ||
      (clipScope !== null && run.clipScope === clipScope),
  );
}
const isSettled = ({ contextState }: PageInfo) =>
  contextState === "matched" || contextState === "unmatched";
const isOrderList = () =>
  Boolean(page) && effectivePageKind(page!) === "order_list";

function questionRun(session: SessionState) {
  const own = pageRun(session);
  const askOf = (entry: ActiveRun | undefined) => {
    const ask =
      isRunning(entry) &&
      runStatuses.get(entry.runShortcode)?.pendingIntervention;
    return ask && ask.interventionId !== answeredId ? ask : null;
  };
  const run = [own, ...session.activeRuns].find(askOf);
  const ask = askOf(run);
  // On its own page the question is the answer, once that page is read.
  return run && ask ? { run, ask, own: run === own && isSettled(page!) } : null;
}
type Question = ReturnType<typeof questionRun>;

function answerFor(
  state: ExtensionState,
  session: SessionState,
  question: Question,
): Answer {
  const account = accountAnswer(state);
  if (account) return account;
  const { origin } = state.connection!;
  const info = page;
  const hint = localPage?.connKey === connKey ? localPage : null;
  if (info?.denied || hint?.denied)
    return {
      title: "Cubby doesn’t read this page",
      detail: "Nothing here is read or sent.",
    };
  if (state.paused)
    return {
      title: "Cubby is paused",
      detail: "Nothing on this browser is read or sent.",
      actions: [
        primary("resume", "Resume Cubby", () => void changePause(false)),
      ],
    };
  if (!info) return waitingAnswer(hint);
  const answer = pageAnswer(origin, info, hint?.known ?? false);
  if (info.detected?.partial && isSettled(info))
    answer.facts = [
      ...(answer.facts ?? []),
      "Read before the page finished loading",
    ];
  const run = pageRun(session);
  if (!run || !isSettled(info)) return { ...answer, note: actionNote(info) };
  const status = runStatuses.get(run.runShortcode);
  const runLink = (text: string) => ({
    href: new URL(status?.runUrl ?? run.runUrl, origin).href,
    text,
  });
  if (question?.own)
    return {
      title: question.ask.prompt,
      detail: run.targetLabel,
      link: answer.link ?? runLink("Open the Run"),
    };
  if (isRunning(run)) {
    const saved = status?.savedOrders;
    return {
      title: "Cubby is working on this",
      detail: run.targetLabel,
      facts: [
        status?.summary,
        saved?.total
          ? `${saved.loaded} of ${saved.total} saved orders checked`
          : null,
      ],
      actions: canOpenSidePanel()
        ? [{ id: "watch", label: "Watch in side panel", go: openSidePanel }]
        : [],
      link: answer.link ?? runLink("Open the Run"),
    };
  }
  const summary = status?.summary ?? "";
  return {
    ...answer,
    note:
      actionNote(info) ??
      (status?.status === "completed"
        ? {
            text: summary || "Cubby finished checking this page.",
            link: runLink("See what changed"),
          }
        : status && !isComplete(info.context?.purchase)
          ? {
              text: `Cubby couldn’t finish this. ${summary}`.trim(),
              problem: true,
              link: runLink("See what happened"),
            }
          : null),
  };
}

/** What stands between this browser and Cubby, or null when nothing does. */
function accountAnswer(state: ExtensionState): Answer | null {
  const { connection } = state;
  const retry: Action = {
    id: "retry-sync",
    label: "Try again",
    go: () => {
      showError(null);
      void start();
    },
  };
  if (!connection)
    return ALLOW_LOCAL_ORIGINS
      ? {
          title: "Choose a Cubby server",
          detail: "Enter its address in settings.",
          actions: [
            primary("choose-server", "Choose a server", () =>
              showSettings(true),
            ),
          ],
        }
      : { title: "Cubby isn’t set up in this build" };
  if (connection.refusedAt)
    return {
      title: "Cubby is off in this browser",
      detail: "Nothing on this browser is read or sent.",
      actions: [
        primary("reenable-browser", "Turn Cubby back on", () =>
          once(null, async () => {
            showError(null);
            await start(
              await sendToWorker<boolean>({ type: "re-enable-browser" }).catch(
                () => false,
              ),
            );
          }),
        ),
      ],
    };
  if (connection.signedOut)
    return {
      title: "Sign in to Cubby",
      detail: "Capture uses your Cubby sign-in. Sign in, then come back here.",
      actions: [
        BROWSER_TARGET === "safari"
          ? primary("signin-link", "Open the Cubby app", "cubby://")
          : primary(
              "signin-link",
              "Sign in",
              new URL("/auth/sign-in", connection.origin || CAPTURE_ORIGINS[0])
                .href,
            ),
        retry,
      ],
    };
  if (configSyncFailed)
    return {
      title: "Cubby is unavailable",
      detail: localPage?.known
        ? "This page was in Cubby at the last sync."
        : "Check your connection and try again.",
      actions: [retry],
    };
  return state.config ? null : { title: "Checking Cubby…" };
}

function waitingAnswer(hint: typeof localPage): Answer {
  if (!hint)
    return {
      title: "Open a website",
      detail: "Cubby shows what it knows about the page here.",
    };
  return {
    title: hint.known ? "This page is in Cubby" : "Checking this page…",
    detail: displayDomain(hint.url),
  };
}

function pageAnswer(origin: string, info: PageInfo, known: boolean): Answer {
  const { context, detected } = info;
  const domain = displayDomain(info.url);
  const open = (path: string, text = "Open in Cubby") => ({
    href: new URL(path, origin).href,
    text,
  });
  const record = context?.purchase ?? context?.product ?? context?.recipe;
  switch (info.contextState) {
    case "deferred":
      return {
        title: "This page hasn’t been checked",
        detail: domain,
        actions: [
          primary("check-page", "Check in Cubby", () => void checkPage(info)),
        ],
      };
    case "failed":
      return {
        title: "Cubby is unavailable",
        detail:
          "“Looking it up in Cubby” didn’t finish. Try again in a moment.",
        actions: [
          primary("retry-page", "Try again", () => {
            void loadContext(info).then(render);
          }),
        ],
        link: record
          ? open("/" + record.shortcode, "Open last known record")
          : null,
      };
    case "account_changed":
      return {
        title: "The Cubby account changed",
        detail: "Sync before using this page.",
        actions: [primary("sync-account", "Sync account", () => void start())],
      };
    case "idle":
    case "loading":
      if (!record)
        return {
          title: known ? "This page is in Cubby" : "Checking this page…",
          detail: domain,
        };
      break;
    case "matched":
    case "unmatched":
      break;
  }
  if (!detected && info.contextState === "unmatched")
    return {
      title: "Cubby couldn’t read this page",
      detail: "Reload the page, then open Capture again.",
    };
  if (detected?.challenge)
    return {
      title: "This site needs you first",
      detail: "Sign in or finish its check, then open Capture again.",
    };
  if (context?.purchase) return purchaseAnswer(info, context.purchase, open);
  if (context?.orderListDiff || isOrderList())
    return orderListAnswer(info, open);
  if (context?.orderStatus === "held")
    return {
      title: "This receipt needs a check",
      detail: "Cubby kept it aside and added no purchase.",
    };
  if (context?.product) {
    const { product } = context;
    const saved = new Set<string>(product.wishlistPartyIds ?? []);
    const names = (context.wishlistParties ?? [])
      .filter((party) => saved.has(party.shortcode))
      .map((party) => party.name);
    return {
      title: "This product is in Cubby",
      detail: product.name,
      facts: [
        count(product.purchaseCount, "Bought once", "Bought # times") ||
          "Not bought yet",
        product.lastPurchasedAt &&
          `Last on ${shortDate(product.lastPurchasedAt)}`,
        names.length > 0 &&
          `On the wishlist for ${new Intl.ListFormat("en-US").format(names)}`,
      ],
      actions: productActions(info, product),
      link: open("/" + product.shortcode),
    };
  }
  if (context?.recipe) {
    const { recipe } = context;
    return {
      title: "This recipe is in Cubby",
      detail: recipe.title,
      facts: [
        count(recipe.cookCount, "Cooked once", "Cooked # times") ||
          "Not cooked yet",
        recipe.lastCookedAt && `Last on ${shortDate(recipe.lastCookedAt)}`,
      ],
      actions: recipe.hasCover
        ? []
        : photoAction(info, "recipe", undefined, {
            targetRecipeId: recipe.shortcode,
          }),
      link: open("/" + recipe.shortcode),
    };
  }
  if (context?.fuzzyProduct)
    return similarAnswer(
      info,
      "product",
      context.fuzzyProduct.name,
      { targetProductId: context.fuzzyProduct.shortcode },
      open("/" + context.fuzzyProduct.shortcode, "Open the match in Cubby"),
    );
  if (context?.fuzzyRecipe)
    return similarAnswer(
      info,
      "recipe",
      context.fuzzyRecipe.title,
      { targetRecipeId: context.fuzzyRecipe.shortcode },
      open("/" + context.fuzzyRecipe.shortcode, "Open the match in Cubby"),
    );
  return chargesAnswer(info, newPageAnswer(info, open));
}

/** The server's own words for the member's charges at this store. */
function chargesAnswer(info: PageInfo, plain: Answer): Answer {
  const { context, detected } = info;
  const charges = context?.charges;
  if (!charges || detected?.kind !== "page") return plain;
  const { title, detail, button } = charges;
  const fill = () =>
    quickAction(info, {
      action: "fill_charges",
      url: detected.pageUrl,
      tables: [],
    });
  const save = plain.actions?.map((one) => ({ ...one, primary: false })) ?? [];
  return {
    title,
    detail,
    actions: [
      ...(button ? [primary("fill-charges", button, fill)] : []),
      ...save,
    ],
  };
}

type Open = (path: string, text?: string) => { href: string; text: string };

const isComplete = (purchase: PageContext["purchase"] | undefined) =>
  purchase?.recommendedAction === "view" && !purchase.openGapCount;

function purchaseAnswer(
  info: PageInfo,
  purchase: NonNullable<PageContext["purchase"]>,
  open: Open,
): Answer {
  const next = purchase.recommendedAction;
  const missing =
    next === "itemize"
      ? "Items missing"
      : count(
          purchase.unlinkedItemCount,
          "# item to match",
          "# items to match",
        ) ||
        count(
          purchase.missingCoverCount,
          "# photo missing",
          "# photos missing",
        ) ||
        count(purchase.openGapCount, "# detail missing", "# details missing") ||
        (next === "view" && purchase.stage === "settled" && "Payment matches");
  const answer: Answer = {
    title:
      next === "review"
        ? "This order needs a check"
        : isComplete(purchase)
          ? "This order is complete"
          : next === "view"
            ? "This order is in Cubby"
            : "This order is missing details",
    detail: purchase.title,
    facts: [money(purchase.amount), shortDate(purchase.date), missing],
    link: open("/" + purchase.shortcode),
  };
  if (next === "review")
    return {
      ...answer,
      link: null,
      actions: [primary("review", "Review in Cubby", answer.link!.href)],
    };
  if (next === "view") return answer;
  return {
    ...answer,
    actions: [
      primary("fill-in", "Fill in this order", () =>
        fillIn(info, {
          targetKind: "purchase",
          shortcode: purchase.shortcode,
          targetLabel: purchase.title || purchase.shortcode,
        }),
      ),
    ],
  };
}

function orderListAnswer(info: PageInfo, open: Open): Answer {
  const { orderListDiff: diff, vendorAccount, vendor } = info.context ?? {};
  const target = vendorAccount?.shortcode ?? vendor?.vendorId;
  const name = vendorAccount?.vendorName ?? vendor?.vendorName;
  const answer: Answer = {
    title: !diff
      ? name
        ? "This is an order history Cubby knows"
        : "Cubby doesn’t know this store account"
      : diff.recordedCount === diff.visibleCount
        ? "Every order here is in Cubby"
        : `${diff.recordedCount} of ${diff.visibleCount} orders here are in Cubby`,
    detail: name ?? "Open an order to save it.",
    facts: diff && [
      count(
        diff.gapCount,
        "# order is missing details",
        "# orders are missing details",
      ),
      count(
        diff.heldCount,
        "# receipt needs a check",
        "# receipts need a check",
      ),
    ],
    link: target ? open("/" + target, `Open ${name} in Cubby`) : null,
  };
  if (!vendorAccount || (diff && !diff.missingCount && !diff.gapCount))
    return answer;
  return {
    ...answer,
    actions: [
      primary("fill-in", diff ? "Fill in the rest" : "Check these orders", () =>
        fillIn(info, {
          targetKind: "vendor_account",
          shortcode: vendorAccount.shortcode,
          targetLabel: vendorAccount.vendorName,
          focusOrderIds: diff?.missingOrderIds ?? [],
          focusPurchaseShortcodes: diff?.gapShortcodes ?? [],
        }),
      ),
    ],
  };
}

/** What this page can still give a Product: any clip also fills price and store. */
function productActions(
  info: PageInfo,
  product: NonNullable<PageContext["product"]>,
): Action[] {
  const targets = { targetProductId: product.shortcode };
  const photo = product.hasCover
    ? []
    : photoAction(info, "product", "enrich", targets);
  if (photo.length || info.detected?.kind !== "product") return photo;
  const action = product.lacksPrice
    ? { id: "add-price", label: "Add price" }
    : product.lacksSeller
      ? { id: "add-store", label: "Add store" }
      : null;
  if (!action) return [];
  return [
    {
      ...action,
      go: () =>
        savePage(info, "product", targets, "enrich", { skipPhotos: true }),
    },
  ];
}

function photoAction(
  info: PageInfo,
  destination: ClipDestination,
  intent: ClipIntent | undefined,
  targets: ClipTargets,
): Action[] {
  if (!info.detected?.image) return [];
  return [
    {
      id: "add-photo",
      label: "Add photo",
      go: () => savePage(info, destination, targets, intent),
    },
  ];
}

/** Two records may be the same; only the member can say. */
function similarAnswer(
  info: PageInfo,
  kind: "product" | "recipe",
  name: string,
  targets: ClipTargets,
  match: Answer["link"],
): Answer {
  return {
    title: `Is this a ${kind} you already have?`,
    detail: name,
    actions: [
      primary("link-match", "Link this page", () =>
        savePage(info, kind, targets, "enrich"),
      ),
      {
        id: "save-new",
        label: `Save as new ${kind}`,
        go: () => savePage(info, kind, { forceCreate: true }),
      },
    ],
    link: match ?? null,
  };
}

/** Whether a new page has something Cubby can save as its own record. */
function hasRecordToSave(info: PageInfo) {
  const { detected } = info;
  if (!detected) return false;
  if (detected.kind !== "page") return true;
  return (
    Boolean(detected.orderId) ||
    detected.candidateOrderIds.length > 0 ||
    detected.passiveDecision?.action === "suggest"
  );
}

function newPageAnswer(info: PageInfo, open: Open): Answer {
  const { detected, context } = info;
  // A saved page can take a moment to match its new record.
  if (note?.shortcode && note.url === info.url && note.connKey === info.connKey)
    return { title: "Saved to Cubby", link: open("/" + note.shortcode) };
  const answer = {
    title: "Not in Cubby yet",
    detail: detected?.title || null,
    facts: [displayDomain(info.url)],
  };
  const kind = detected?.kind ?? "page";
  if (kind === "pdf")
    return { ...answer, facts: ["Right-click a link to a PDF to save it"] };
  if (!hasRecordToSave(info)) return answer;
  const product = kind === "product";
  const known = product || kind === "recipe" || kind === "order";
  const save = primary(
    "clip-save",
    known ? `Save ${kind}` : "Save to Cubby",
    () =>
      savePage(
        info,
        known ? kind : "auto",
        product ? noteTargets() : {},
        kind === "order" ? "save" : undefined,
      ),
  );
  const wishlist: Action = {
    id: "save-wishlist",
    label: "Save to wishlist",
    go: () => saveToWishlist(info),
  };
  return {
    ...answer,
    actions:
      product && context?.wishlistParties?.length ? [save, wishlist] : [save],
  };
}

async function checkPage(info: PageInfo) {
  const rev = pageRevision;
  const state = await stateFor(info, rev);
  if (state && (await ensureFreshConfig(state.connection)))
    await readAgain(info, rev).catch(() => {});
  await endCheck();
}

/** The one action under way, and the page it is for, if any. */
let busy: { info: PageInfo | null } | null = null;

/**
 * Runs one member action at a time. Buttons stay busy until `work` has also
 * read back what it changed, so a second click never sends twice. Once the
 * action's page or account is gone, `live` turns false.
 */
function once(
  info: PageInfo | null,
  work: (live: () => boolean) => Promise<void>,
) {
  if (busy) return;
  const own = { info };
  busy = own;
  const live = () => busy === own;
  renderBusy();
  void work(live)
    .catch(() => {})
    .then(() => {
      if (!live()) return;
      busy = null;
      return render();
    });
}

/** A disabled button drops focus, so a busy one only ignores clicks. */
function renderBusy() {
  for (const node of document.querySelectorAll(
    "#answer-actions button, #question button, #more button",
  ))
    if (busy) node.setAttribute("aria-disabled", "true");
    else node.removeAttribute("aria-disabled");
}
document.addEventListener(
  "click",
  (event) => {
    if (!(event.target as Element).closest('[aria-disabled="true"]')) return;
    event.preventDefault();
    event.stopPropagation();
  },
  { capture: true },
);

/** What the member's last action on a page did. */
let note:
  | (Note & {
      url: string;
      connKey: string | null;
      shortcode?: string | null;
    })
  | null = null;
const actionNote = (info: PageInfo) =>
  note?.url === info.url && note.connKey === info.connKey ? note : null;

/** Lets go of what the last page was doing. */
function resetAction() {
  if (busy?.info) busy = null;
  note = null;
  refreshWhenLoaded = false;
}

/** Runs one member action for `info`; late answers never touch another page. */
function act(
  info: PageInfo,
  text: string,
  work: (
    live: () => boolean,
  ) => Promise<(Note & { shortcode?: string | null; saved?: boolean }) | null>,
) {
  if (busy || page !== info) return;
  const at = { url: info.url, connKey: info.connKey };
  note = text ? { ...at, text } : null;
  once(info, async (live) => {
    void render();
    const done = await work(live).catch(() => null);
    if (!live()) return;
    note = {
      ...at,
      ...(done ?? {
        text: "Couldn’t reach Cubby. Check your connection and try again.",
        problem: true,
      }),
    };
    if (!note.text) note = null;
    if (!done?.saved || page !== info) return;
    void render();
    await loadContext(info);
  });
}

/** Asks Cubby to fill in a record, starting from the page in view. */
function fillIn(
  info: PageInfo,
  target: {
    targetKind: "purchase" | "vendor_account";
    shortcode: string;
    targetLabel: string;
    focusOrderIds?: string[];
    focusPurchaseShortcodes?: string[];
  },
) {
  const { focusOrderIds, focusPurchaseShortcodes, ...record } = target;
  const { detected, tab } = info;
  const attach =
    detected &&
    !detected.challenge &&
    isHttpsUrl(detected.pageUrl) &&
    tab.id !== undefined;
  act(info, "Starting…", async () => {
    if (attach) {
      const live = await currentTab();
      if (live?.id !== tab.id || live?.url !== info.url || live.pendingUrl)
        return {
          text: "The page changed. Open Capture again on the page you want.",
          problem: true,
        };
    }
    const res = await sendToWorker<
      { ok: true } | { ok: false; message: string } | null
    >({
      type: "investigate",
      ...record,
      ...(attach
        ? {
            url: detected.pageUrl,
            tabId: tab.id!,
            ...(focusOrderIds ? { focusOrderIds } : {}),
            ...(focusPurchaseShortcodes ? { focusPurchaseShortcodes } : {}),
          }
        : {}),
      ...(info.grantId ? { expectedGrantId: info.grantId } : {}),
    });
    if (!res) return null;
    if (!res.ok) return { text: res.message, problem: true };
    void pollRuns();
    return { text: "" };
  });
}

/** The longest a save waits for the similar check before it goes ahead. */
const SIMILAR_WAIT_MS = 8_000;

/** Whether similar items were checked, or null when none had to be. */
async function similarChecked(info: PageInfo): Promise<boolean | null> {
  if (!info.similar) return null;
  const late = new Promise<false>((resolve) => {
    setTimeout(() => resolve(false), SIMILAR_WAIT_MS);
  });
  const checked = await Promise.race([info.similar, late]);
  // A match that arrives after the save has started has nothing to ask.
  info.similar = null;
  info.similarPending = false;
  return checked;
}

function savePage(
  info: PageInfo,
  destination: ClipDestination,
  targets: ClipTargets,
  intent?: ClipIntent,
  options: { skipPhotos?: boolean } = {},
) {
  const tabId = info.tab.id;
  if (tabId === undefined) return;
  const waiting = info.similarPending;
  if (busy || page !== info) return;
  beginSteps(0);
  if (waiting) beginStep("similar");
  const clip = (to: ClipTargets) =>
    sendToWorker<ClipResult | null>({
      type: "clip",
      tabId,
      destination,
      targets: to,
      intent,
      ...options,
      ...(info.detected ? { expectedPageUrl: info.detected.pageUrl } : {}),
      expectedTabUrl: info.url,
      ...(info.grantId ? { expectedGrantId: info.grantId } : {}),
    }).catch(() => null);
  act(info, "", async (live) => {
    const checked = await similarChecked(info);
    if (waiting && (info.context?.fuzzyProduct || info.context?.fuzzyRecipe)) {
      endSteps();
      return { text: "Not saved yet. Check this match first." };
    }
    const res = await clip(targets);
    if (!live()) return null;
    const stopped = endSteps();
    if (!res || (stopped && !res.ok && res.reason === "unavailable"))
      return {
        text: `“${stopped ?? "Saving to Cubby"}” didn’t finish. ${res && !res.ok ? res.message : "Try again in a moment."}`,
        problem: true,
      };
    if (!res.ok) return { text: res.message, problem: true };
    const { response, cover, bookkeepingWarning } = res;
    if (isPendingOrderClip(response)) {
      void pollRuns();
      if (bookkeepingWarning && info.connKey)
        return {
          text: bookkeepingWarning,
          link: {
            href: new URL(
              `/runs/${response.runShortcode}`,
              info.connKey.split("|")[0],
            ).href,
            text: "Open the Run",
          },
        };
      return { text: "" };
    }
    const saved = {
      text: `${clipSummary(response)}${checked === false ? " Similar items weren’t checked." : ""}${bookkeepingWarning ? ` ${bookkeepingWarning}` : ""}`,
      problem:
        response.stage === "needs_review" || response.reviewReasons.length > 0,
      shortcode: response.entity?.shortcode ?? null,
      saved: true,
    };
    const { connection } = await readState();
    if (!cover || !saved.shortcode || !connection) return saved;
    note = { ...saved, url: info.url, connKey: info.connKey };
    beginSteps(0);
    beginStep("photos");
    void render();
    const targetRecipeId = saved.shortcode;
    const fetched = await cubby(connection, "clip", {
      body: { ...cover, targetRecipeId },
      expectedGrantId: info.grantId,
    }).catch(() => null);
    if (!live()) return null;
    // Only a site that gives Cubby no photo needs this browser's own copy.
    const own = fetched?.status === 409 ? await clip({ targetRecipeId }) : null;
    if (!live()) return null;
    endSteps();
    if (!fetched || fetched.status >= 500)
      saved.text += " Cubby is still getting the photo.";
    else if (!fetched.ok && !(own?.ok && own.response.attachedMedia.length))
      saved.text += " The photo wasn’t saved.";
    return saved;
  });
}

function quickAction(info: PageInfo, action: QuickActionRequest) {
  if (busy || page !== info) return;
  const isRead = action.action === "fill_charges";
  if (isRead) beginSteps(0);
  act(info, isRead ? "" : "Saving…", async (live) => {
    const res = await sendToWorker<
      | { ok: true; result: QuickActionResponse }
      | { ok: false; message: string }
      | null
    >({
      type: "quick-action",
      action,
      tabId: info.tab.id!,
      ...(info.grantId ? { expectedGrantId: info.grantId } : {}),
    });
    if (isRead && live()) endSteps();
    if (!res) return null;
    if (!res.ok) return { text: res.message, problem: true };
    const { summary, entityUrl, runShortcode } = res.result;
    if (runShortcode) {
      void pollRuns();
      return { text: "" };
    }
    if (!entityUrl) return { text: summary, problem: true };
    const { origin } = new URL(info.connKey!.split("|")[0]!);
    return {
      text: summary,
      link: {
        href: new URL(entityUrl, origin).href,
        text: "Open what you saved",
      },
      saved: true,
    };
  });
}

const noteInput = byId<HTMLInputElement>("save-note");
const tagsInput = byId<HTMLInputElement>("save-tags");
const partySelect = byId<HTMLSelectElement>("wishlist-party");
const projectSearch = byId<HTMLInputElement>("project-search");
const projectResults = byId("project-results");

const noteTargets = (): ClipTargets => {
  const text = noteInput.value.trim();
  return text ? { note: text } : {};
};

function saveToWishlist(info: PageInfo) {
  const party = partySelect.value;
  if (!party) return;
  const text = noteInput.value.trim();
  const product = info.context?.product;
  if (product) {
    quickAction(info, {
      action: "save_product_to_wishlist",
      productShortcode: product.shortcode,
      ledgerPartyId: party,
      ...(text ? { note: text } : {}),
    });
    return;
  }
  const tags = tagsInput.value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  savePage(info, "product", {
    ...noteTargets(),
    wishlistPartyId: party,
    ...(text ? { wishlistNote: text } : {}),
    ...(tags.length ? { wishlistTags: tags } : {}),
  });
}

function saveToProject(target: {
  kind: "project" | "task";
  shortcode: string;
}) {
  const info = page;
  const url = info?.detected?.pageUrl;
  if (!info || !url) return;
  const text = noteInput.value.trim();
  const product = info.context?.product?.shortcode;
  quickAction(info, {
    action: "save_page_to_project",
    target,
    url,
    title: (info.detected?.title || displayDomain(url)).slice(0, 280),
    ...(text ? { note: text } : {}),
    ...(product ? { productShortcode: product } : {}),
  });
}

let moreKey = "";
let morePresentationKey = "";
let chosenWishlistParty = "";
/** Notes, wishlists, projects and tasks: every other place a page can go. */
function renderMore(state: ExtensionState) {
  const info = page;
  const detected = info?.detected;
  const kind = info ? effectivePageKind(info) : "page";
  const box = byId<HTMLDetailsElement>("more");
  box.hidden =
    !connKey ||
    state.paused ||
    configSyncFailed ||
    !info ||
    info.denied ||
    !detected ||
    detected.challenge === true ||
    !isHttpsUrl(detected.pageUrl) ||
    (info.contextState !== "matched" && info.contextState !== "unmatched") ||
    ["order", "order_list", "pdf"].includes(kind);
  if (box.hidden || !info) return;
  const { product, wishlistParties, recentProjects, currentPartyId } =
    info.context ?? {};
  const parties = wishlistParties ?? [];
  const projects = (recentProjects ?? []).slice(0, 5);
  const isNew = !hasContextMatch(info.context) && detected?.kind === "product";
  byId("save-note-label").textContent = isNew
    ? "Variant or note"
    : "Note to save with it";
  byId("save-tags-row").hidden = !isNew || !parties.length;
  byId("wishlist-row").hidden =
    !parties.length || !(product || (isNew && parties.length > 1));
  byId("wishlist-save").hidden = !product;
  const key = JSON.stringify([connKey, info.tab.id, info.url]);
  const presentationKey = JSON.stringify([
    currentPartyId,
    parties.map(({ shortcode, name }) => [shortcode, name]),
    projects.map(({ shortcode, name }) => [shortcode, name]),
  ]);
  if (key === moreKey && presentationKey === morePresentationKey) return;
  if (key !== moreKey) {
    // A plain page has no other way in, so these are its answer.
    box.open = kind === "page" && !hasRecordToSave(info);
    byId("more-label").textContent = box.open
      ? "Save this page"
      : "More ways to save";
    for (const input of [noteInput, tagsInput, projectSearch]) input.value = "";
    projectResults.replaceChildren();
    chosenWishlistParty = "";
  }
  moreKey = key;
  morePresentationKey = presentationKey;
  partySelect.replaceChildren(
    ...parties.map((party) => new Option(party.name, party.shortcode)),
  );
  if (!parties.some((party) => party.shortcode === chosenWishlistParty))
    chosenWishlistParty = "";
  const preferredParty = chosenWishlistParty || currentPartyId;
  if (
    preferredParty &&
    parties.some((party) => party.shortcode === preferredParty)
  )
    partySelect.value = preferredParty;
  byId("recent-projects").replaceChildren(
    ...projects.map(({ name, shortcode }) =>
      button(name, () => saveToProject({ kind: "project", shortcode })),
    ),
  );
}

partySelect.addEventListener("change", () => {
  chosenWishlistParty = partySelect.value;
});

byId("wishlist-save").addEventListener("click", () => {
  if (page) saveToWishlist(page);
});

let searchTimer: ReturnType<typeof setTimeout> | null = null;
projectSearch.addEventListener("input", () => {
  if (searchTimer !== null) clearTimeout(searchTimer);
  const query = projectSearch.value.trim();
  const key = moreKey;
  if (query.length < 2) {
    projectResults.replaceChildren();
    return;
  }
  searchTimer = setTimeout(() => {
    void (async () => {
      if (!grantId || key !== moreKey) return;
      const res = await sendToWorker<
        { ok: true; result: SearchResponse } | { ok: false } | null
      >({ type: "search", query, expectedGrantId: grantId }).catch(() => null);
      if (key !== moreKey || projectSearch.value.trim() !== query) return;
      const hits = (res?.ok ? res.result.results : []).flatMap(
        ({ kind, title, shortcode }) =>
          kind === "project" || kind === "task"
            ? [button(title, () => saveToProject({ kind, shortcode }))]
            : [],
      );
      projectResults.replaceChildren(
        ...(hits.length
          ? hits
          : [
              element("p", {
                className: "muted",
                text: res?.ok
                  ? "No project or task matches."
                  : "Couldn’t search Cubby. Try again.",
              }),
            ]),
      );
      renderBusy();
    })();
  }, 180);
});

let questionKey = "";
/** The last question Cubby took an answer to; its Run can lag behind. */
let answeredId: string | null = null;
let questionNote: Note | null = null;
let shownQuestion: Question = null;
const questionUrl = byId<HTMLInputElement>("question-url");
const questionText = byId<HTMLInputElement>("question-text");

/** Cubby's open question. A draft belongs to one question and one account. */
function renderQuestion(question: Question) {
  shownQuestion = question;
  const section = byId("question");
  const focused = section.contains(document.activeElement);
  section.hidden = !question;
  if (!question) {
    if (focused) byId("answer-title").focus({ preventScroll: true });
    return;
  }
  const key = JSON.stringify([
    grantId,
    question.run.runShortcode,
    question.ask.taskId,
    question.ask.interventionId,
  ]);
  if (key !== questionKey) {
    questionKey = key;
    questionNote = null;
    questionUrl.value = "";
    questionText.value = "";
  }
  const { ask, run, own } = question;
  byId("question-heading").hidden = own;
  byId("question-prompt").textContent = ask.prompt;
  byId("question-target").textContent = run.targetLabel;
  byId("question-url-row").hidden = ask.kind !== "missing_url";
  byId("question-text-label").textContent =
    ask.kind === "clarification" ? "Your answer" : "Note (optional)";
  byId("question-open").hidden = !isHttpsUrl(ask.openUrl);
  const status = byId("question-status");
  status.hidden = !questionNote;
  status.textContent = questionNote?.text ?? "";
  status.classList.toggle("problem", Boolean(questionNote?.problem));
}

function answerQuestion(action: "continue" | "cancel") {
  const question = shownQuestion;
  const key = questionKey;
  const expectedGrantId = grantId;
  const { interventionId, taskId, kind } = question?.ask ?? {};
  if (!question || !interventionId || !taskId || busy || !expectedGrantId)
    return;
  const url =
    action === "continue" && kind === "missing_url"
      ? questionUrl.value.trim()
      : "";
  const text = questionText.value.trim();
  if (url && !isHttpsUrl(url)) {
    questionNote = {
      text: "Enter a page address that starts with https://, or clear the field.",
      problem: true,
    };
    void render();
    questionUrl.focus();
    return;
  }
  questionNote = { text: "Sending…" };
  once(null, async () => {
    void render();
    const res = await sendToWorker<
      | { ok: true; result: RunInterventionResponse }
      | { ok: false; message: string }
      | null
    >({
      type: "run-intervention",
      runShortcode: question.run.runShortcode,
      expectedGrantId,
      intervention: {
        interventionId,
        taskId,
        action,
        ...(url ? { url } : {}),
        ...(text ? { note: text } : {}),
      },
    }).catch(() => null);
    if (res?.ok && res.result.accepted && res.result.action === action)
      answeredId = interventionId;
    else if (key === questionKey)
      questionNote = {
        text:
          res && !res.ok
            ? res.message
            : "Couldn’t confirm your answer. Try again.",
        problem: true,
      };
    await pollRuns();
  });
}

byId("question-form").addEventListener("submit", (event) => {
  event.preventDefault();
  answerQuestion("continue");
});
byId("question-skip").addEventListener("click", () => answerQuestion("cancel"));
byId("question-open").addEventListener("click", () => {
  const url = shownQuestion?.ask.openUrl;
  if (url) void sendToWorker({ type: "open-url-tab", url });
});

/** The pages Cubby read for this record, in the side panel. */
function renderSteps(state: ExtensionState, session: SessionState) {
  const run = connKey && !state.paused ? pageRun(session) : undefined;
  const status = run && runStatuses.get(run.runShortcode);
  const steps = status?.steps ?? [];
  byId("steps-section").hidden = !isSidePanel || !steps.length;
  if (!isSidePanel || !status || !state.connection) return;
  const runLink = byId<HTMLAnchorElement>("steps-link");
  runLink.href = new URL(status.runUrl, state.connection.origin).href;
  byId("steps").replaceChildren(
    ...steps.map((step) => {
      const done = step.status === "completed";
      const failed =
        !done &&
        (!isRunning(run) || ["failed", "expired"].includes(step.status));
      const row = element("li", {
        className: failed ? "problem" : done ? "done" : "",
      });
      row.append(
        step.title || displayDomain(step.url),
        element("small", {
          text: failed ? "Couldn’t read" : done ? "Read" : "Reading…",
        }),
      );
      return row;
    }),
  );
}

function effectivePageKind(info: PageInfo): PageKind {
  const detected = info.detected;
  if (!detected) return "page";
  if (detected.kind !== "page") return detected.kind;
  if (info.context?.product || info.context?.fuzzyProduct) return "product";
  if (info.context?.recipe || info.context?.fuzzyRecipe) return "recipe";
  if (info.context?.orderListDiff) return "order_list";
  if (info.context?.purchase || info.context?.orderStatus) return "order";
  return detected.kind;
}

const STAGE_LABELS: Record<Stage, string> = {
  settled: "Settled",
  itemized: "Itemized",
  needs_review: "Needs review",
  captured: "Captured",
};

function outcomeLabel(record: ActivityRecord) {
  if (record.kind === "background" && record.previews?.length)
    return "Preview only";
  if (record.outcome === "failed")
    return record.kind === "background" ? "Couldn’t read" : "Not sent";
  if (record.outcome === "refused") return "Refused";
  if (record.outcome === "needs_human") return "Needs you";
  if (record.stage) return STAGE_LABELS[record.stage];
  if (record.outcome === "replayed") return "Already in Cubby";
  return record.outcome === "saved" ? "Saved" : "Sent";
}

function activeRunOutcome(
  run: ActiveRun,
  status: RunStatusResponse | undefined,
): { label: string; problem: boolean } {
  if (!runEnded(run)) {
    return status?.pendingIntervention
      ? { label: "Needs you", problem: true }
      : { label: "Working", problem: false };
  }
  if (status?.pendingIntervention) {
    return { label: "Needs you", problem: true };
  }
  const finalStatus = status?.status ?? run.terminalStatus;
  if (finalStatus === "completed") {
    return { label: "Finished", problem: false };
  }
  if (finalStatus === "failed" || finalStatus === "cancelled") {
    return { label: "Couldn’t finish", problem: true };
  }
  return { label: "Couldn’t check", problem: true };
}

const isProblem = (record: ActivityRecord) =>
  ["failed", "refused", "needs_human"].includes(record.outcome) ||
  record.stage === "needs_review";

/** Checks one parcel again after the member cleared what stopped it. */
function retryParcel(
  resumeParcel: string,
  retryOrigin: string,
  initiatingGrantId: string,
): HTMLElement[] {
  const feedback = element("span", { className: "muted" });
  feedback.setAttribute("role", "status");
  const check = async () => {
    retry.disabled = true;
    const current = await readState();
    if (
      current.config?.config.grant.id !== initiatingGrantId ||
      current.paused ||
      current.connection?.signedOut ||
      current.connection?.refusedAt
    ) {
      feedback.textContent =
        "Check the current browser connection before retrying.";
      retry.disabled = false;
      return;
    }
    const { sites, enabled, packagesPaused } = await carrierEligibility(
      initiatingGrantId,
      current,
    );
    const siteStatus = sites.find(
      (entry) => entry.origin === retryOrigin,
    )?.status;
    const problem =
      !enabled.length || !siteStatus || siteStatus === "disabled"
        ? "disabled"
        : packagesPaused
          ? "package_paused"
          : siteStatus;
    if (problem && problem !== "eligible") {
      feedback.textContent = {
        disabled: "Turn on this carrier in settings after verification.",
        package_paused:
          "Resume package checks in Capture settings before retrying.",
        denied: "Cubby doesn’t open this address.",
        permission_missing:
          "Allow site access at the top of Capture before retrying.",
        verification_paused:
          "Resume tracking at the top of Capture before retrying.",
      }[problem];
      retry.disabled = false;
      return;
    }
    feedback.textContent = "Checking this parcel…";
    const started = await sendToWorker<number | null>({
      type: "check-now",
      grantId: initiatingGrantId,
      resumeParcel,
    }).catch(() => null);
    feedback.textContent =
      started === null
        ? "Couldn’t reach Capture."
        : started
          ? "See the new check in Recent activity."
          : "No retry started. Check that tracking is enabled and this parcel still needs verification.";
    retry.disabled = !!started;
  };
  const retry = button("Retry parcel", () => {
    void check().catch(() => {
      retry.disabled = false;
      feedback.textContent = "Couldn’t read tracking settings.";
    });
  });
  return [retry, feedback];
}

type ActivityRow = {
  at: number;
  title: string;
  href: string | null;
  outcome: string;
  /** About the open page, whose answer already says it. */
  own: boolean;
  problem?: boolean;
  facts?: (string | null | undefined)[];
  /** A parcel check that stopped, to run again. */
  parcel?: { shortcode: string; origin: string } | null;
};

function activityRow(row: ActivityRow) {
  const title = element("h3");
  title.append(row.href ? link(row.href, row.title) : row.title);
  const facts = element("p", { className: "muted" });
  const status = element("span", { text: row.outcome });
  status.classList.toggle("problem", Boolean(row.problem));
  facts.append(status);
  for (const fact of row.facts ?? [])
    if (fact) facts.append(" · ", element("span", { text: fact }));
  const item = element("li");
  item.append(title, facts);
  if (row.parcel && grantId)
    item.append(
      ...retryParcel(row.parcel.shortcode, row.parcel.origin, grantId),
    );
  return item;
}

function activityRows(
  { origin }: Connection,
  state: ExtensionState,
  session: SessionState,
): ActivityRow[] {
  const at = (path: string) => new URL(path, origin).href;
  const { purchase, product, recipe, orderStatus } = page?.context ?? {};
  const shown = [purchase, product, recipe, page && actionNote(page)];
  const saved = state.activity.map((record) => {
    const { entityShortcode: shortcode, orderId, retryOrigin } = record;
    const browserCheck = shortcode && record.key === "evidence:" + shortcode;
    return {
      at: Date.parse(record.at),
      title: record.title,
      href: shortcode
        ? at("/" + shortcode)
        : orderId
          ? at("/search?q=" + encodeURIComponent(orderId))
          : null,
      outcome: outcomeLabel(record),
      own: shortcode
        ? shown.some((entry) => entry?.shortcode === shortcode)
        : orderStatus === "held" && orderId === page?.detected?.orderId,
      problem: isProblem(record),
      facts: [
        record.kind === "background" &&
        (isProblem(record) || browserCheck) &&
        record.detail &&
        !record.title.includes(record.detail)
          ? record.detail
          : null,
        browserCheck
          ? `${record.outcome === "saved" ? "Checked" : "Attempted"} ${new Date(record.at).toLocaleString()}`
          : shortDate(record.at),
        money(record.total),
        record.enrichment,
        record.previews?.map((preview) => preview.title).join(", "),
      ],
      parcel:
        !state.paused &&
        shortcode &&
        retryOrigin &&
        record.key === "evidence:" + shortcode
          ? { shortcode, origin: retryOrigin }
          : null,
    };
  });
  const runs = session.activeRuns.map((run) => {
    const status = runStatuses.get(run.runShortcode);
    const { label, problem } = activeRunOutcome(run, status);
    return {
      at: run.startedAt,
      title: run.targetLabel,
      href: at(run.runUrl),
      own: run === pageRun(session),
      problem,
      facts: [
        !isRunning(run) && problem && status?.summary ? status.summary : null,
      ],
      outcome: label,
    };
  });
  return [...saved, ...runs]
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, 20);
}

let shownActivity = "";
/** Everything this browser saved or asked Cubby to do, newest first. */
function renderRecent(state: ExtensionState, session: SessionState) {
  const rows =
    connKey && state.connection
      ? activityRows(state.connection, state, session)
      : [];
  // Redrawing drops keyboard focus, so do it only when something changed.
  const key = JSON.stringify([connKey, rows]);
  if (key === shownActivity) return;
  shownActivity = key;
  byId("captures").replaceChildren(...rows.map(activityRow));
  byId("captures-empty").hidden = rows.length > 0;
  const [first] = rows;
  const label =
    first && !first.own ? `Last: ${first.outcome} · ${first.title}` : "";
  byId("latest-activity").replaceChildren(
    label && first?.href ? link(first.href, label) : label,
  );
}

byId("open-settings").addEventListener("click", () => showSettings(true));
byId("close-settings").addEventListener("click", () => showSettings(false));
byId("open-panel").addEventListener("click", openSidePanel);

let renderQueued = false;
chrome.runtime.onMessage.addListener((message) => {
  const told = message as WorkerStepMessage | null;
  if (told?.type === "step" && (!page || told.tabId === page.tab.id))
    beginStep(told.step, told.page);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && Object.hasOwn(changes, "activeRuns"))
    void pollRuns();
  if (
    (area === "local" &&
      Object.keys(changes).some(
        (key) =>
          [
            "connection",
            "config",
            "paused",
            "activity",
            "packagesPaused",
          ].includes(key) ||
          key.startsWith("trackingChoice:") ||
          key.startsWith("evidencePause:"),
      )) ||
    (area === "session" &&
      Object.keys(changes).some(
        (key) =>
          key === "evidenceHandoff" ||
          key.startsWith(SIGN_IN_TAB) ||
          key.startsWith(TAB_WORK_PREFIX),
      ))
  ) {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      void render();
    });
  }
});

async function ensureFreshConfig(
  connection: NonNullable<ExtensionState["connection"]>,
): Promise<boolean> {
  beginSteps();
  beginStep("connect");
  return refreshConfig(connection);
}

async function refreshConfig(
  connection: NonNullable<ExtensionState["connection"]>,
): Promise<boolean> {
  let synced = await sendToWorker<boolean>({ type: "sync-config" }).catch(
    () => false,
  );
  if (!synced) {
    const res = await syncConfig(connection, { force: true }).catch(() => null);
    synced = res?.status === "ok";
  }
  configSyncFailed = !synced;
  if (synced) showError(null);
  return synced;
}

if (isSidePanel) {
  let tabRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleTabRefresh = () => {
    if (tabRefreshTimer !== null) clearTimeout(tabRefreshTimer);
    tabRefreshTimer = setTimeout(() => {
      tabRefreshTimer = null;
      void (async () => {
        const tab = await currentTab();
        if (tab?.id === page?.tab.id && tab?.url === page?.url) return;
        const rev = ++pageRevision;
        page = null;
        localPage = null;
        resetAction();
        const state = await readState();
        const hint = await readLocalPage(state, tab);
        if (rev !== pageRevision) return;
        localPage = hint;
        await render();
        if (
          rev !== pageRevision ||
          !tab?.url ||
          tab.id === undefined ||
          !state.connection ||
          state.connection.refusedAt ||
          state.paused
        )
          return;
        const synced = await ensureFreshConfig(state.connection);
        if (synced && rev === pageRevision) {
          // Passive panel navigation consults the local index. Unknown pages
          // stay local until the member chooses Check in Cubby.
          await loadPage(await readState(), {
            mode: "known_only",
            pinnedTab: { id: tab.id, url: tab.url, rev },
          }).catch(() => {});
        }
        await endCheck();
      })();
    }, 180);
  };
  chrome.tabs.onActivated.addListener(() => scheduleTabRefresh());
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
    if (tab.active && (changeInfo.status === "complete" || changeInfo.url)) {
      void render();
      scheduleTabRefresh();
    }
  });
}

/** The settings refresh a check runs beside; what it says wins. */
let syncing: Promise<boolean> | null = null;

/**
 * Shows what this browser knows, then asks Cubby. `synced` when the worker has
 * just refreshed Cubby's settings itself.
 */
async function start(synced = false) {
  await ensureDefaultConnection();
  const state = await readState();
  const tab = await currentTab();
  const beforeRender = pageRevision;
  const hint = await readLocalPage(state, tab);
  if (beforeRender !== pageRevision) return;
  localPage = hint;
  await render();
  const rev = pageRevision;
  void refreshSidePanelOpen(tab?.windowId);
  void refreshUpdaterStatus();
  const { connection } = state;
  if (connection && !connection.refusedAt) {
    // A new account starts its own polling; this restarts one that gave up.
    if (runPollFailures) void pollRuns();
    if (synced) {
      configSyncFailed = false;
      beginSteps();
    }
    const load = async (rev: number) =>
      loadPage(await readState(), {
        mode: isSidePanel ? "known_only" : "active",
        ...(tab?.url && tab.id !== undefined
          ? { pinnedTab: { id: tab.id, url: tab.url, rev } }
          : {}),
      }).catch(() => {});
    if (synced || isSidePanel || !state.config || connection.signedOut) {
      const fresh = synced || (await ensureFreshConfig(connection));
      if (fresh && rev === pageRevision) await load(rev);
    } else {
      // Cubby itself refuses a disabled browser or another account, so the
      // page is asked about while the settings are on their way.
      beginSteps();
      const sync = refreshConfig(connection).then(async (fresh) => {
        await render();
        return fresh;
      });
      syncing = sync;
      await load(rev);
      await endCheck();
      // Another account's settings dropped the page; ask again as that one.
      if ((await sync) && !page) {
        beginSteps();
        await load(pageRevision);
      }
    }
  }
  await endCheck();
}

initSettings({
  close: () => showSettings(false),
  render,
  reload: start,
});
void start();
