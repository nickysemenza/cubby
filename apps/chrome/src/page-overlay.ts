/** Shows on a page that Cubby is reading it, or what it waits for there. */
import { mayRead } from "./config-sync.ts";
import { readState } from "./state.ts";

/** Lives on after a worker that went away, then removes itself. */
const OVERLAY_TTL_MS = 5_000;
const DONE_TOAST_MS = 2_200;
const REDRAW_MS = 500;
const DEFAULT_READ_LABEL = "Cubby is reading this page";

export const READ_STOPPED = "You stopped this. Nothing was saved.";

type OverlayTone = "reading" | "waiting" | "done";
type TabFaviconKind = "working" | "waiting";

const svgDataUrl = (svg: string) =>
  `data:image/svg+xml,${encodeURIComponent(svg)}`;

const FAVICONS: Record<TabFaviconKind, string> = {
  working: svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#0d7d45"/><path d="M4.2 3.8l7.6 4.1-3.3 1-1.3 3.3-3-8.4Z" fill="#ffffff"/></svg>`,
  ),
  waiting: svgDataUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#ce4907"/><path d="M8 4.2v4.6" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/><circle cx="8" cy="11.6" r="1.2" fill="#ffffff"/></svg>`,
  ),
};

let styles: Promise<string> | undefined;
const loadStyles = () =>
  (styles ??= Promise.all(
    ["brand.css", "page-overlay.css"].map(async (file) =>
      (await fetch(chrome.runtime.getURL(file))).text(),
    ),
    // The brand's shared tokens hang on `:root`, which a shadow tree lacks.
  ).then((sheets) => sheets.join("\n").replaceAll(":root,", ":host,")));

export type ReadContext = {
  why: string;
  runUrl?: string;
  storeName?: string;
};

export function runContext(
  origin: string,
  run: string,
  why: string,
  storeName?: string,
): ReadContext {
  return {
    why,
    runUrl: new URL("/runs/" + encodeURIComponent(run), origin).href,
    ...(storeName ? { storeName } : {}),
  };
}

type Note = {
  context?: ReadContext;
  says: string;
  ttlMs: number;
  silent?: boolean;
  stoppable?: boolean;
  tone?: OverlayTone;
  favicon?: TabFaviconKind;
};
type FaviconHandle = {
  kind: TabFaviconKind;
  link: HTMLLinkElement;
  saved: HTMLLinkElement[];
  restore(): void;
};
type OverlayHandle = {
  context?: ReadContext;
  says: string;
  tone: OverlayTone;
  stoppable: boolean;
  favicon?: TabFaviconKind;
  update(nextSays: string, nextTtlMs: number): void;
  keep(nextTtlMs: number): void;
  end(): void;
};
type World = {
  cubbyOverlay?: OverlayHandle;
  cubbyFavicon?: FaviconHandle;
};

/**
 * Draws the overlay on the page at `url`, or keeps/updates the one already
 * there. It hangs beside `body` with nothing in the light DOM, so no page
 * read, settling check or text comparison can meet it. Optional tab favicon
 * swaps touch only `document.head` after probing `data:` image load so strict
 * CSP pages keep their original icon untouched. Self-contained, to be injected.
 */
function drawOverlay(
  css: string,
  url: string,
  {
    says,
    context,
    ttlMs,
    silent,
    stoppable = false,
    tone = "reading",
    favicon,
  }: Note,
  faviconHref: string | null,
) {
  const bare = (href: string) => href.split("#")[0];
  if (bare(location.href) !== bare(url) || !document.body) return false;
  const world = globalThis as World;

  const restoreFavicon = () => {
    const active = world.cubbyFavicon;
    if (!active) return;
    delete world.cubbyFavicon;
    active.link.remove();
    const head = document.head;
    if (head) {
      for (const node of active.saved) {
        if (!node.isConnected) head.append(node);
      }
    }
  };

  const applyFavicon = (
    kind: TabFaviconKind | undefined,
    href: string | null,
  ) => {
    if (!kind || !href) {
      restoreFavicon();
      return;
    }
    if (
      world.cubbyFavicon?.kind === kind &&
      world.cubbyFavicon.link.isConnected
    )
      return;
    const probe = new Image();
    probe.addEventListener(
      "load",
      () => {
        if (world.cubbyOverlay?.favicon !== kind) return;
        const head = document.head;
        if (!head) return;
        const previous = world.cubbyFavicon;
        const saved =
          previous?.saved ??
          [
            ...head.querySelectorAll<HTMLLinkElement>(
              'link[rel~="icon"], link[rel="shortcut icon"]',
            ),
          ].filter((el) => !el.hasAttribute("data-cubby-favicon"));
        if (previous) {
          previous.link.remove();
        } else {
          for (const node of saved) node.remove();
        }
        const link = document.createElement("link");
        link.rel = "icon";
        link.type = "image/svg+xml";
        link.href = href;
        link.setAttribute("data-cubby-favicon", "1");
        head.append(link);
        world.cubbyFavicon = {
          kind,
          link,
          saved,
          restore: restoreFavicon,
        };
      },
      { once: true },
    );
    probe.src = href;
  };

  const existing = world.cubbyOverlay;
  if (
    existing &&
    existing.context?.runUrl === context?.runUrl &&
    existing.context?.why === context?.why &&
    existing.tone === tone &&
    existing.stoppable === stoppable &&
    existing.favicon === favicon
  ) {
    if (existing.says !== says) existing.update(says, ttlMs);
    else existing.keep(ttlMs);
    applyFavicon(favicon, faviconHref);
    return true;
  }

  // Keep saved original favicons intact across tone transitions (e.g. reading -> waiting).
  const preserveFavicon = Boolean(favicon && faviconHref);
  if (existing) {
    const keptFavicon = preserveFavicon ? world.cubbyFavicon : undefined;
    if (keptFavicon) delete world.cubbyFavicon;
    existing.end();
    if (keptFavicon) world.cubbyFavicon = keptFavicon;
  }

  const host = document.createElement("cubby-reading");
  const root = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  root.adoptedStyleSheets = [sheet];
  const add = (parent: ParentNode, tag: string, className?: string) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    parent.append(element);
    return element;
  };
  const frame = add(root, "div", "frame");
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  frame.dataset["theme"] = dark ? "dark" : "light";
  frame.dataset["tone"] = tone;
  frame.lang = "en";
  frame.dir = "ltr";
  const pill = add(frame, "div", "pill");
  if (tone === "done") {
    const ns = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(ns, "svg");
    icon.setAttribute("viewBox", "0 0 16 16");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("class", "check");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M3.5 8.4l2.8 2.8 6.2-6.4");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "2.1");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    icon.append(path);
    pill.append(icon);
  } else {
    const dot = add(pill, "span", "dot");
    dot.setAttribute("aria-hidden", "true");
  }
  const copy = context ? add(pill, "div", "copy") : pill;
  if (context) {
    const header = add(copy, "div", "purpose");
    add(header, "span").textContent = context.why;
    if (context.runUrl) {
      const link = document.createElement("a");
      link.href = context.runUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "View run";
      header.append(link);
    }
  }
  const text = add(copy, "p");
  let timer: ReturnType<typeof setTimeout>;
  const end = () => {
    clearTimeout(timer);
    host.remove();
    delete world.cubbyOverlay;
    restoreFavicon();
  };
  const keep = (nextTtlMs: number) => {
    clearTimeout(timer);
    timer = setTimeout(end, nextTtlMs);
    // A page that replaces its document takes the overlay with it.
    if (!host.isConnected) document.documentElement.append(host);
  };
  const update = (nextSays: string, nextTtlMs: number) => {
    handle.says = nextSays;
    text.textContent = nextSays;
    keep(nextTtlMs);
  };
  if (stoppable) {
    const stop = add(pill, "button");
    stop.textContent = "Stop reading";
    for (const type of ["pointerdown", "mousedown", "keydown", "keyup"])
      stop.addEventListener(type, (event) => event.stopPropagation());
    stop.addEventListener("click", (event) => {
      event.stopPropagation();
      if (!event.isTrusted) return;
      end();
      chrome.runtime?.sendMessage({ type: "stop-reading" })?.catch(() => {});
    });
  }
  const handle: OverlayHandle = {
    context,
    says,
    tone,
    stoppable,
    favicon,
    update,
    keep,
    end,
  };
  world.cubbyOverlay = handle;
  keep(ttlMs);
  applyFavicon(favicon, faviconHref);
  // A live region speaks only what changes after it is there.
  if (!silent) text.role = "status";
  setTimeout(() => (text.textContent = handle.says));
  return true;
}

async function draw(tabId: number, url: string, note: Note) {
  const css = await loadStyles();
  const faviconHref = note.favicon ? FAVICONS[note.favicon] : null;
  const [frame] = await chrome.scripting
    .executeScript({
      target: { tabId },
      injectImmediately: true,
      func: drawOverlay,
      args: [css, url, note, faviconHref],
    })
    // Not every page takes scripts: the blank one a tab starts on does not.
    .catch(() => []);
  return frame?.result ? frame : null;
}

export const erase = (tabId: number, documentId?: string) =>
  chrome.scripting
    .executeScript({
      target: { tabId, ...(documentId && { documentIds: [documentId] }) },
      injectImmediately: true,
      func: () => {
        const world = globalThis as World;
        world.cubbyOverlay?.end();
        world.cubbyFavicon?.restore();
      },
    })
    .catch(() => []);

/** The address in `tabId` when Cubby may read it, so also draw on it. */
async function readableUrl(tabId: number) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return mayRead(tab, await readState()) ? tab.url : null;
}

const reads = new Set<PageRead>();
const readingListeners = new Set<() => void>();

const notifyReadingChanged = () => {
  for (const listener of readingListeners) listener();
};

/** Subscribe to active reading-tab changes (tab groups & toolbar badge). */
export function onReadingTabsChanged(listener: () => void) {
  readingListeners.add(listener);
  return () => {
    readingListeners.delete(listener);
  };
}

/** Active reading tabs mapped to their optional server/caller store label. */
export function activeReadingTabStores(): Map<number, string | undefined> {
  const active = new Map<number, string | undefined>();
  for (const read of reads) {
    if (read.tabId !== undefined && !read.stopped && !read.over) {
      const store = read.context?.storeName?.trim() || undefined;
      if (!active.has(read.tabId) || store) active.set(read.tabId, store);
    }
  }
  return active;
}

/** Tab IDs currently being read by at least one live `PageRead`. */
export function activeReadingTabs(): Set<number> {
  return new Set(activeReadingTabStores().keys());
}

const wanted = (tabId: number) =>
  [...reads].some((r) => r.tabId === tabId && !r.stopped && !r.over);

/** Leaves a note on the page at `url` in `tabId`, unless Cubby reads there. */
export const leaveNote = async (tabId: number, url: string, note: Note) =>
  wanted(tabId) ? null : draw(tabId, url, note);

/** Shows a brief green confirmation pill once a wait clears on `tabId`. */
export const flashDone = (tabId: number, url: string, says: string) =>
  leaveNote(tabId, url, { says, ttlMs: DONE_TOAST_MS, tone: "done" });

/** The document each tab's overlay is in, so removing it meets no later one. */
const drawnIn = new Map<number, string | undefined>();

async function remove(tabId: number) {
  if (!drawnIn.has(tabId)) return;
  const documentId = drawnIn.get(tabId);
  drawnIn.delete(tabId);
  // Without a name for its document, one on a forbidden page ends by itself.
  if (!documentId && !(await readableUrl(tabId))) return;
  await erase(tabId, documentId);
}

/**
 * One read of a tab. Two can meet in the same tab: each keeps its own Stop,
 * and the overlay stays until the last one ends. Its owner must `end` it.
 */
export class PageRead {
  constructor(readonly context?: ReadContext) {}
  /** The member pressed Stop: nothing more may leave the browser. */
  stopped = false;
  over = false;
  tabId?: number;
  #says = DEFAULT_READ_LABEL;
  #spoken = false;
  #timer?: ReturnType<typeof setInterval>;

  /** Keeps the overlay on `tabId`, also over the pages it goes on to. */
  show(tabId: number, says?: string) {
    this.tabId = tabId;
    if (says) this.#says = says;
    const wasWanted = wanted(tabId);
    reads.add(this);
    if (!wasWanted) notifyReadingChanged();
    const redraw = () =>
      void this.#draw(tabId).catch(() => (styles = undefined));
    this.#timer = setInterval(redraw, REDRAW_MS);
    redraw();
    return this;
  }

  /** Updates the live phase text shown in the pill without restarting it. */
  setPhase(says: string) {
    if (this.#says === says) return;
    this.#says = says;
    if (this.tabId !== undefined && !this.stopped && !this.over) {
      const tabId = this.tabId;
      void this.#draw(tabId).catch(() => (styles = undefined));
    }
  }

  async #draw(tabId: number) {
    await loadStyles();
    const url = await readableUrl(tabId);
    if (!wanted(tabId)) return;
    if (!url) return await remove(tabId);
    const frame = await draw(tabId, url, {
      says: this.#says,
      context: this.context,
      ttlMs: OVERLAY_TTL_MS,
      silent: this.#spoken,
      stoppable: true,
      tone: "reading",
      favicon: "working",
    });
    if (!frame) return;
    this.#spoken = true;
    drawnIn.set(tabId, frame.documentId);
    if (!wanted(tabId)) await remove(tabId);
  }

  /** Takes Stop away first, so `stopped` is final. A stuck page may keep it. */
  async end() {
    clearInterval(this.#timer);
    const hadTab = this.tabId;
    this.over = true;
    if (hadTab !== undefined && !wanted(hadTab)) {
      notifyReadingChanged();
      await Promise.race([
        remove(hadTab),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }
    reads.delete(this);
  }
}

/** The member's Stop: whoever reads this tab finds out before it sends. */
export function stopReading(tabId: number) {
  let changed = false;
  for (const read of reads) {
    if (read.tabId === tabId && !read.stopped) {
      read.stopped = true;
      changed = true;
    }
  }
  if (changed && !wanted(tabId)) notifyReadingChanged();
  void remove(tabId);
}
