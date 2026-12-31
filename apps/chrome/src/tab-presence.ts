/**
 * Browser-chrome presence for Cubby Capture:
 * - One tracked Cubby tab group per window (`⏳ Cubby` green while working,
 *   `⚠️ Cubby` orange and auto-expanded when any tab needs sign-in/check,
 *   plain `Cubby` green while idle). Tracking group IDs in session storage
 *   prevents duplicate ghost groups when titles change.
 * - Unified global toolbar badge and tooltip across sign-in/CAPTCHA waits,
 *   paused carrier checks, and active reads.
 */
import { isHttpsUrl } from "./api.ts";
import { BROWSER_TARGET } from "./capture-origins.ts";
import { displayDomain, siteOf } from "./deny-list.ts";
import { activeReadingTabStores } from "./page-overlay.ts";
import {
  effectiveTrackingOrigins,
  evidencePaused,
  isActiveGrant,
  MEMBER_WAITS,
  readState,
} from "./state.ts";

const TAB_GROUP_LOCK = "cubby-tab-group";
const GROUPS_KEY = "cubbyTabGroups";
const ALERTED_GROUPS_KEY = "cubbyAlertedGroups";

const GROUP_TITLES = {
  idle: "Cubby",
  working: "⏳ Cubby",
  alert: "⚠️ Cubby",
} as const;

const CUBBY_GROUP_RE = /^(?:(?:⏳|⚠️)\s+)?Cubby(?:\s+·\s+.+)?$/u;
const MAX_STORE_TITLE_CHARS = 24;

type StoredWait = {
  grantId?: string;
  url?: string;
  tabId?: number;
  ask?: { kind?: string };
  passed?: boolean;
};

type GroupState = keyof typeof GROUP_TITLES;

function clipStoreLabel(name: string): string {
  const clean = name.replace(/\s+/gu, " ").trim();
  if (clean.length <= MAX_STORE_TITLE_CHARS) return clean;
  return clean.slice(0, MAX_STORE_TITLE_CHARS - 1).trimEnd() + "…";
}

function uniqueStoreLabels(stores: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of stores) {
    const clean = raw.replace(/\s+/gu, " ").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
  }
  unique.sort((a, b) => a.localeCompare(b));
  return unique;
}

/**
 * Formats the Cubby tab group title for idle, working (with one or several
 * store names), and alert states while preserving the existing status markers.
 * @public Read by the extension-page test.
 */
export function formatTabGroupTitle(
  state: GroupState,
  stores: readonly string[] = [],
): string {
  if (state !== "working") return GROUP_TITLES[state];
  const unique = uniqueStoreLabels(stores);
  if (unique.length === 0) return GROUP_TITLES.working;
  const first = clipStoreLabel(unique[0]!);
  if (unique.length === 1) return `${GROUP_TITLES.working} · ${first}`;
  return `${GROUP_TITLES.working} · ${first} +${unique.length - 1}`;
}

function storeLabelForTab(
  tab: Pick<chrome.tabs.Tab, "id" | "url">,
  readingStores: ReadonlyMap<number, string | undefined>,
): string {
  const explicit = tab.id !== undefined ? readingStores.get(tab.id) : undefined;
  if (explicit) return explicit;
  return tab.url && isHttpsUrl(tab.url) ? displayDomain(tab.url) : "";
}

function canUseTabGroups() {
  return (
    BROWSER_TARGET !== "safari" &&
    typeof chrome !== "undefined" &&
    typeof chrome.tabs?.group === "function" &&
    typeof chrome.tabGroups?.query === "function" &&
    typeof chrome.tabGroups?.update === "function"
  );
}

async function readGroupMap(): Promise<Record<string, number>> {
  const raw = (await chrome.storage.session.get(GROUPS_KEY))[GROUPS_KEY];
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, number> = {};
  for (const [win, id] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof id === "number") result[win] = id;
  }
  return result;
}

async function writeGroupMap(map: Record<string, number>): Promise<void> {
  await chrome.storage.session.set({ [GROUPS_KEY]: map });
}

async function readAlertedGroups(): Promise<number[]> {
  const raw = (await chrome.storage.session.get(ALERTED_GROUPS_KEY))[
    ALERTED_GROUPS_KEY
  ];
  return Array.isArray(raw)
    ? raw.filter((id): id is number => typeof id === "number")
    : [];
}

async function writeAlertedGroups(ids: number[]): Promise<void> {
  await chrome.storage.session.set({ [ALERTED_GROUPS_KEY]: ids });
}

async function activeAskingWaits(): Promise<
  Required<Pick<StoredWait, "url" | "tabId">>[]
> {
  const state = await readState();
  if (state.paused || !isActiveGrant(state, null)) return [];
  const grantId = state.config?.config.grant.id;
  if (!grantId) return [];
  const raw = (await chrome.storage.session.get(MEMBER_WAITS))[MEMBER_WAITS];
  if (!Array.isArray(raw)) return [];
  return (raw as StoredWait[]).filter(
    (wait): wait is Required<Pick<StoredWait, "url" | "tabId">> =>
      Boolean(
        wait &&
        wait.grantId === grantId &&
        wait.ask &&
        !wait.passed &&
        typeof wait.tabId === "number" &&
        typeof wait.url === "string",
      ),
  );
}

async function findWindowGroup(
  windowId: number | undefined,
  groupMap: Record<string, number>,
): Promise<chrome.tabGroups.TabGroup | null> {
  const key = windowId !== undefined ? String(windowId) : null;
  const trackedId = key !== null ? groupMap[key] : undefined;
  const query = chrome.tabGroups?.query;
  if (!query) return null;
  const all = await query(windowId !== undefined ? { windowId } : {}).catch(
    () => [],
  );
  if (trackedId !== undefined) {
    const tracked = all.find((group) => group.id === trackedId);
    if (tracked) return tracked;
  }
  return (
    all.find((group) =>
      typeof group.title === "string"
        ? CUBBY_GROUP_RE.test(group.title)
        : false,
    ) ?? null
  );
}

async function syncTabGroupsUnlocked(): Promise<void> {
  if (!canUseTabGroups()) return;
  const queryGroups = chrome.tabGroups.query;
  const updateGroup = chrome.tabGroups.update;
  if (!queryGroups || !updateGroup) return;
  const [groupMap, alertedList, waits, allGroups, allTabs] = await Promise.all([
    readGroupMap(),
    readAlertedGroups(),
    activeAskingWaits(),
    queryGroups({}).catch(() => []),
    chrome.tabs.query({}).catch(() => []),
  ]);

  const waitingTabIds = new Set(waits.map((wait) => wait.tabId));
  const readingTabStores = activeReadingTabStores();
  const alerted = new Set(alertedList);

  const liveById = new Map(allGroups.map((group) => [group.id, group]));
  const cubbyGroupIds = new Set<number>();
  const nextGroupMap: Record<string, number> = {};

  // Retain tracked groups that still exist.
  for (const [winKey, groupId] of Object.entries(groupMap)) {
    const group = liveById.get(groupId);
    if (group) {
      cubbyGroupIds.add(group.id);
      nextGroupMap[winKey] = group.id;
    }
  }
  // Discover any existing Cubby-titled groups not yet in session storage.
  for (const group of allGroups) {
    if (group.title && CUBBY_GROUP_RE.test(group.title)) {
      cubbyGroupIds.add(group.id);
      const winKey = String(group.windowId);
      if (nextGroupMap[winKey] === undefined) nextGroupMap[winKey] = group.id;
    }
  }

  const tabsByGroup = new Map<number, chrome.tabs.Tab[]>();
  for (const tab of allTabs) {
    if (tab.groupId === undefined || tab.groupId < 0) continue;
    const list = tabsByGroup.get(tab.groupId) ?? [];
    list.push(tab);
    tabsByGroup.set(tab.groupId, list);
  }

  for (const groupId of cubbyGroupIds) {
    const group = liveById.get(groupId);
    const tabs = tabsByGroup.get(groupId) ?? [];
    if (!group || tabs.length === 0) {
      alerted.delete(groupId);
      continue;
    }
    const hasWaiting = tabs.some(
      (tab) => tab.id !== undefined && waitingTabIds.has(tab.id),
    );
    const readingTabs = tabs.filter(
      (tab) => tab.id !== undefined && readingTabStores.has(tab.id),
    );
    const hasReading = readingTabs.length > 0;
    const desiredState: GroupState = hasWaiting
      ? "alert"
      : hasReading
        ? "working"
        : "idle";
    const desiredTitle = formatTabGroupTitle(
      desiredState,
      readingTabs.map((tab) => storeLabelForTab(tab, readingTabStores)),
    );
    const desiredColor: chrome.tabGroups.Color =
      desiredState === "alert" ? "orange" : "green";

    const update: {
      title?: string;
      color?: chrome.tabGroups.Color;
      collapsed?: boolean;
    } = {};
    if (group.title !== desiredTitle) update.title = desiredTitle;
    if (group.color !== desiredColor) update.color = desiredColor;

    if (desiredState === "alert") {
      // Auto-expand once on transition into alert; respect manual collapse after.
      if (!alerted.has(groupId)) {
        if (group.collapsed !== false) update.collapsed = false;
        alerted.add(groupId);
      }
    } else {
      alerted.delete(groupId);
    }

    if (Object.keys(update).length > 0) {
      await updateGroup(groupId, update).catch(() => {});
    }
  }

  // Drop alerted IDs for groups that no longer exist.
  for (const id of alerted) {
    if (!liveById.has(id)) alerted.delete(id);
  }

  await Promise.all([
    writeGroupMap(nextGroupMap),
    writeAlertedGroups([...alerted]),
  ]);
}

/**
 * Tucks a background capture tab into this window's single Cubby tab group.
 * Keeps the group collapsed unless it is currently alerting for a member wait.
 */
export async function tuckTabInCubbyGroup(
  tabId: number,
  mayGroup?: (tabId: number) => boolean,
): Promise<void> {
  if (!canUseTabGroups()) return;
  await navigator.locks.request(TAB_GROUP_LOCK, async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.active || (mayGroup && !mayGroup(tabId))) return;
      const groupMap = await readGroupMap();
      const existing = await findWindowGroup(tab.windowId, groupMap);
      const groupTab = chrome.tabs.group;
      const updateGroup = chrome.tabGroups.update;
      if (!groupTab || !updateGroup) return;
      const assignedId = await groupTab(
        existing ? { tabIds: tabId, groupId: existing.id } : { tabIds: tabId },
      );
      if (tab.windowId !== undefined) {
        groupMap[String(tab.windowId)] = assignedId;
        await writeGroupMap(groupMap);
      }
      const alerted = new Set(await readAlertedGroups());
      if (!alerted.has(assignedId)) {
        await updateGroup(assignedId, { collapsed: true }).catch(() => {});
      }
      await syncTabGroupsUnlocked();
    } catch {
      // Gracefully skip grouping where unsupported (e.g. headless or incognito).
    }
  });
}

/** Reconciles every Cubby tab group's title, color, and alert expansion. */
async function syncTabGroups(): Promise<void> {
  if (!canUseTabGroups()) return;
  await navigator.locks.request(TAB_GROUP_LOCK, syncTabGroupsUnlocked);
}

let badgeRevision = 0;

/**
 * Updates the default (window-wide) toolbar badge and tooltip across
 * waiting sign-ins/CAPTCHAs, paused carrier checks, and active reads.
 * Per-tab saved/suggested badges (`✓`, `+`) still take precedence on their tab.
 */
async function refreshGlobalBadge(): Promise<void> {
  if (BROWSER_TARGET === "safari" || typeof chrome === "undefined") return;
  const revision = ++badgeRevision;
  const state = await readState();
  const { config } = state;
  const grantId = isActiveGrant(state, null) ? config?.config.grant.id : null;

  let pausedCarriers = 0;
  let waitingSites: string[] = [];
  if (grantId) {
    const automaticOrigins = config?.config.automaticSetup?.trackingOrigins;
    const [origins, waits] = await Promise.all([
      effectiveTrackingOrigins(automaticOrigins),
      state.paused ? Promise.resolve([]) : activeAskingWaits(),
    ]);
    const pauseFlags = await Promise.all(
      origins.map((origin) => evidencePaused(grantId, origin)),
    );
    pausedCarriers = pauseFlags.filter(Boolean).length;
    waitingSites = [
      ...new Set(waits.map((wait) => siteOf(wait.url).replace(/\/$/u, ""))),
    ];
  }
  const readingTabStores = state.paused
    ? new Map<number, string | undefined>()
    : activeReadingTabStores();
  const workingCount = readingTabStores.size;
  if (revision !== badgeRevision) return;

  const attentionCount = waitingSites.length + pausedCarriers;
  if (attentionCount > 0) {
    const text = attentionCount > 1 ? String(Math.min(attentionCount, 9)) : "!";
    const title =
      waitingSites.length === 1 && pausedCarriers === 0
        ? `${waitingSites[0]} needs you — Cubby Capture`
        : pausedCarriers === 1 && waitingSites.length === 0
          ? "Package check needs verification — Cubby Capture"
          : `${attentionCount} sites need you — Cubby Capture`;
    await chrome.action.setBadgeText({ text }).catch(() => {});
    await chrome.action
      .setBadgeBackgroundColor({ color: "#ce4907" })
      .catch(() => {});
    await chrome.action
      .setBadgeTextColor?.({ color: "#ffffff" })
      .catch(() => {});
    await chrome.action.setTitle({ title }).catch(() => {});
    return;
  }

  if (workingCount > 0) {
    const workingStores = uniqueStoreLabels(
      [...readingTabStores.values()].filter((store): store is string =>
        Boolean(store),
      ),
    );
    const workingTitle =
      workingStores.length === 0
        ? "Cubby is working…"
        : workingStores.length === 1
          ? `Cubby is reading ${clipStoreLabel(workingStores[0]!)}…`
          : `Cubby is reading ${clipStoreLabel(workingStores[0]!)} +${workingStores.length - 1}…`;
    await chrome.action.setBadgeText({ text: "…" }).catch(() => {});
    await chrome.action
      .setBadgeBackgroundColor({ color: "#0d7d45" })
      .catch(() => {});
    await chrome.action
      .setBadgeTextColor?.({ color: "#ffffff" })
      .catch(() => {});
    await chrome.action.setTitle({ title: workingTitle }).catch(() => {});
    return;
  }

  await chrome.action.setBadgeText({ text: "" }).catch(() => {});
  await chrome.action.setTitle({ title: "Cubby Capture" }).catch(() => {});
}

/** Syncs both Cubby tab groups and the global toolbar badge. */
export async function syncPresence(): Promise<void> {
  await Promise.all([syncTabGroups(), refreshGlobalBadge()]);
}
