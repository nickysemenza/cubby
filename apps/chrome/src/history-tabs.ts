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
  capture: (tabId: number, signal: AbortSignal) => Promise<boolean>,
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
    if (
      tab.active ||
      (change.url !== undefined &&
        change.url !== (started ? url : "about:blank")) ||
      (started && completed && change.status === "loading") ||
      (tab.pendingUrl !== undefined &&
        tab.pendingUrl !== (started ? url : "about:blank"))
    ) {
      departure.abort();
      return;
    }
    if (change.status !== "complete") return;
    if (!started) blankLoaded(true);
    else if (tab.url === url) {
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
    return await capture(id, lifetime);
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
        tab.url === url &&
        tab.status === "complete"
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
