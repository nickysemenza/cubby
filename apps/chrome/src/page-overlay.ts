/** Shows on a page that Cubby is reading it, or what it waits for there. */
import { mayRead } from "./config-sync.ts";
import { readState } from "./state.ts";

/** Lives on after a worker that went away, then removes itself. */
const OVERLAY_TTL_MS = 5_000;
const REDRAW_MS = 500;

export const READ_STOPPED = "You stopped this. Nothing was saved.";

let styles: Promise<string> | undefined;
const loadStyles = () =>
  (styles ??= Promise.all(
    ["brand.css", "page-overlay.css"].map(async (file) =>
      (await fetch(chrome.runtime.getURL(file))).text(),
    ),
    // The brand's shared tokens hang on `:root`, which a shadow tree lacks.
  ).then((sheets) => sheets.join("\n").replaceAll(":root,", ":host,")));

type Note = {
  says: string;
  ttlMs: number;
  silent?: boolean;
  stoppable?: boolean;
};
type World = {
  cubbyOverlay?: { says: string; keep(): void; end(): void };
};

/**
 * Draws the overlay on the page at `url`, or keeps the one already there.
 * It hangs beside `body` with nothing in the light DOM, so no page read,
 * settling check or text comparison can meet it. Self-contained, to be
 * injected. True when the page has it.
 */
function drawOverlay(
  css: string,
  url: string,
  { says, ttlMs, silent, stoppable }: Note,
) {
  const bare = (href: string) => href.split("#")[0];
  if (bare(location.href) !== bare(url) || !document.body) return false;
  const world = globalThis as World;
  if (world.cubbyOverlay?.says === says) {
    world.cubbyOverlay.keep();
    return true;
  }
  world.cubbyOverlay?.end();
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
  frame.lang = "en";
  frame.dir = "ltr";
  const pill = add(frame, "div", "pill");
  const text = add(pill, "p");
  let timer: ReturnType<typeof setTimeout>;
  const end = () => {
    clearTimeout(timer);
    host.remove();
    delete world.cubbyOverlay;
  };
  const keep = () => {
    clearTimeout(timer);
    timer = setTimeout(end, ttlMs);
    // A page that replaces its document takes the overlay with it.
    if (!host.isConnected) document.documentElement.append(host);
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
  world.cubbyOverlay = { says, keep, end };
  keep();
  // A live region speaks only what changes after it is there.
  if (!silent) text.role = "status";
  setTimeout(() => (text.textContent = says));
  return true;
}

async function draw(tabId: number, url: string, note: Note) {
  const css = await loadStyles();
  const [frame] = await chrome.scripting
    .executeScript({
      target: { tabId },
      injectImmediately: true,
      func: drawOverlay,
      args: [css, url, note],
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
      func: () => (globalThis as World).cubbyOverlay?.end(),
    })
    .catch(() => []);

/** The address in `tabId` when Cubby may read it, so also draw on it. */
async function readableUrl(tabId: number) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return mayRead(tab, await readState()) ? tab.url : null;
}

const reads = new Set<PageRead>();
const wanted = (tabId: number) =>
  [...reads].some((r) => r.tabId === tabId && !r.stopped && !r.over);

/** Leaves a note on the page at `url` in `tabId`, unless Cubby reads there. */
export const leaveNote = async (tabId: number, url: string, note: Note) =>
  wanted(tabId) ? null : draw(tabId, url, note);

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
  /** The member pressed Stop: nothing more may leave the browser. */
  stopped = false;
  over = false;
  tabId?: number;
  #spoken = false;
  #timer?: ReturnType<typeof setInterval>;

  /** Keeps the overlay on `tabId`, also over the pages it goes on to. */
  show(tabId: number) {
    this.tabId = tabId;
    reads.add(this);
    const redraw = () =>
      void this.#draw(tabId).catch(() => (styles = undefined));
    this.#timer = setInterval(redraw, REDRAW_MS);
    redraw();
    return this;
  }

  async #draw(tabId: number) {
    await loadStyles();
    const url = await readableUrl(tabId);
    if (!wanted(tabId)) return;
    if (!url) return await remove(tabId);
    const frame = await draw(tabId, url, {
      says: "Cubby is reading this page",
      ttlMs: OVERLAY_TTL_MS,
      silent: this.#spoken,
      stoppable: true,
    });
    if (!frame) return;
    this.#spoken = true;
    drawnIn.set(tabId, frame.documentId);
    if (!wanted(tabId)) await remove(tabId);
  }

  /** Takes Stop away first, so `stopped` is final. A stuck page may keep it. */
  async end() {
    clearInterval(this.#timer);
    this.over = true;
    if (this.tabId !== undefined && !wanted(this.tabId))
      await Promise.race([
        remove(this.tabId),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
    reads.delete(this);
  }
}

/** The member's Stop: whoever reads this tab finds out before it sends. */
export function stopReading(tabId: number) {
  for (const read of reads) if (read.tabId === tabId) read.stopped = true;
  void remove(tabId);
}
