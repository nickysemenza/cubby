import { evidencePage } from "./page-evidence.ts";
import { orderNumber } from "./retailers.ts";

// Allow referral rewrites even after the initial load completes.
// Tracking and returns can identify different packages on the same order.
export function sameDestination(requested: string, actual: string) {
  if (actual === requested) return true;
  const order = orderNumber(requested);
  if (order) {
    const kind = (raw: string) =>
      new URL(raw).pathname
        .replace(/\/ref=[^/]*\/?$/u, "")
        .replace(/\/$/u, "")
        .replace(
          /^\/gp\/(?:your-account\/order-details|css\/summary\/edit\.html)$/u,
          "/your-orders/order-details",
        );
    return orderNumber(actual) === order && kind(actual) === kind(requested);
  }
  const from = evidencePage(requested),
    to = evidencePage(actual);
  if (from?.kind === "product")
    return to?.kind === "product" && from.asin === to.asin;
  if (
    (from?.kind === "shipment" || from?.kind === "return") &&
    from.kind === to?.kind &&
    from.orderId
  ) {
    const identity = (raw: string) => {
      const u = new URL(raw);
      u.pathname = u.pathname.replace(/\/ref=[^/]*\/?$/u, "");
      u.searchParams.delete("ref");
      u.searchParams.sort();
      return u.href;
    };
    return identity(requested) === identity(actual);
  }
  return from?.kind === "gift_card" && to?.kind === "gift_card";
}

const DETAIL_LOAD_TIMEOUT = 15_000;

// IDs live only for this worker instance. After a worker restart no existing
// tab can be claimed or closed as part of a new history run.
const ownedDetails = new Set<number>();
const historyTabKey = (tabId: number) => "historyDetail:" + tabId;

export async function ignoreHistoryDetail(tabId: number, active: boolean) {
  if (ownedDetails.has(tabId)) return true;
  const key = historyTabKey(tabId);
  const stored = await chrome.storage.session.get(key);
  if (ownedDetails.has(tabId)) return true;
  if (!stored[key]) return false;
  // The managed load can finish after a timeout or service worker restart.
  // Consume that completion without treating it as a visit by the member.
  await chrome.storage.session.remove(key);
  return !active;
}

export function forgetHistoryDetail(tabId: number) {
  return chrome.storage.session.remove(historyTabKey(tabId));
}

export async function withHistoryDetail(
  windowId: number | undefined,
  url: string,
  signal: AbortSignal,
  capture: (
    tabId: number,
    signal: AbortSignal,
    landed: string,
  ) => Promise<boolean>,
) {
  if (signal.aborted) return false;
  // Own the ID before navigating so the generic detail handler cannot race us.
  const created = await chrome.tabs.create({
    active: false,
    url: "about:blank",
    windowId,
  });
  const id = created.id;
  if (id === undefined) return false;
  ownedDetails.add(id);

  const departure = new AbortController();
  const lifetime = AbortSignal.any([signal, departure.signal]);
  let completed = false;
  let landed = url;
  let started = false;
  let blankLoaded: (loaded: boolean) => void = () => {};
  let detailLoaded: (loaded: boolean) => void = () => {};
  const blank = new Promise<boolean>((resolve) => {
    blankLoaded = resolve;
  });
  const ready = new Promise<boolean>((resolve) => {
    detailLoaded = resolve;
  });
  const abortLoad = () => {
    blankLoaded(false);
    detailLoaded(false);
  };
  const onActivated = ({ tabId }: { tabId: number }) => {
    if (tabId === id) departure.abort();
  };
  const onRemoved = (tabId: number) => {
    if (tabId === id) departure.abort();
  };
  const onUpdated: chrome.tabs.TabUpdated = (tabId, change, tab) => {
    if (tabId !== id) return;
    const expected = (value: string) =>
      !started ? value === "about:blank" : sameDestination(url, value);
    if (
      tab.active ||
      (change.url !== undefined && !expected(change.url)) ||
      (tab.pendingUrl !== undefined && (!expected(tab.pendingUrl) || completed))
    ) {
      departure.abort();
      return;
    }
    if (change.status !== "complete") return;
    if (!started) blankLoaded(true);
    else if (tab.url && expected(tab.url)) {
      landed = tab.url;
      completed = true;
      detailLoaded(true);
    } else departure.abort();
  };

  chrome.tabs.onActivated.addListener(onActivated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  chrome.tabs.onUpdated.addListener(onUpdated);
  lifetime.addEventListener("abort", abortLoad, { once: true });
  const timer = setTimeout(abortLoad, DETAIL_LOAD_TIMEOUT);
  try {
    // This marker suppresses a later load. It never authorizes closing a tab.
    await chrome.storage.session.set({ [historyTabKey(id)]: true });
    const initial = await chrome.tabs.get(id);
    if (
      lifetime.aborted ||
      initial.active ||
      (initial.url !== undefined && initial.url !== "about:blank")
    )
      return false;
    if (initial.status !== "complete" && !(await blank)) return false;
    if (lifetime.aborted) return false;
    started = true;
    await chrome.tabs.update(id, { url });
    if (!(await ready) || lifetime.aborted) return false;
    return await capture(id, lifetime, landed);
  } finally {
    clearTimeout(timer);
    try {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (
        completed &&
        tab &&
        !departure.signal.aborted &&
        !tab.active &&
        !tab.pendingUrl &&
        tab.url &&
        sameDestination(url, tab.url)
      )
        await chrome.tabs.remove(id);
      if (!tab || tab.status === "complete" || !started)
        await forgetHistoryDetail(id);
    } finally {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      lifetime.removeEventListener("abort", abortLoad);
      ownedDetails.delete(id);
    }
  }
}
