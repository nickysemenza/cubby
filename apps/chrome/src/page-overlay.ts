/** Shows on a page that Cubby is reading it, with a way to stop the read. */

/** Lives on after a worker that went away, then removes itself. */
const OVERLAY_TTL_MS = 5_000;
const REDRAW_MS = 500;

type Read = { stopped: boolean; timer?: ReturnType<typeof setInterval> };
const reads = new Map<number, Read>();

export const READ_STOPPED = "You stopped this. Nothing was saved.";
export const isReadStopped = (tabId: number | undefined) =>
  tabId !== undefined && reads.get(tabId)?.stopped === true;

let styles: Promise<string> | undefined;
const loadStyles = () =>
  (styles ??= Promise.all(
    ["brand.css", "page-overlay.css"].map(async (file) =>
      (await fetch(chrome.runtime.getURL(file))).text(),
    ),
    // The brand's shared tokens hang on `:root`, which a shadow tree lacks.
  ).then((sheets) => sheets.join("\n").replaceAll(":root,", ":host,")));

/**
 * Draws the overlay, keeps the one already there, or removes it without `css`.
 * It hangs beside `body` with nothing in the light DOM, so no page read,
 * settling check or text comparison can meet it. Self-contained, to be
 * injected. True when it drew a new one.
 */
function drawOverlay(css: string | null, ttlMs: number, announce: boolean) {
  const world = globalThis as { cubbyOverlay?: { keep(): void; end(): void } };
  if (css === null) world.cubbyOverlay?.end();
  world.cubbyOverlay?.keep();
  if (css === null || world.cubbyOverlay || !document.body) return false;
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
  const stop = add(pill, "button");
  stop.textContent = "Stop reading";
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
  for (const type of ["pointerdown", "mousedown", "keydown", "keyup", "click"])
    stop.addEventListener(type, (event) => event.stopPropagation());
  stop.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    end();
    void chrome.runtime?.sendMessage({ type: "stop-reading" });
  });
  world.cubbyOverlay = { keep, end };
  keep();
  // A live region speaks only what changes after it is there.
  if (announce) text.role = "status";
  setTimeout(() => (text.textContent = "Cubby is reading this page"));
  return true;
}

const inject = (tabId: number, css: string | null, announce = false) =>
  chrome.scripting
    .executeScript({
      target: { tabId },
      injectImmediately: true,
      func: drawOverlay,
      args: [css, OVERLAY_TTL_MS, announce],
    })
    .then(([frame]) => frame?.result === true)
    // Not every page takes scripts: the blank one a tab starts on does not.
    .catch(() => false);

/** Keeps the overlay on `tabId`, also over the pages it goes on to. */
export function showReading(tabId: number) {
  void hideReading(tabId);
  const read: Read = { stopped: false };
  reads.set(tabId, read);
  let announced = false;
  const draw = async () => {
    const css = await loadStyles();
    if (reads.get(tabId) !== read || read.stopped) return;
    if (await inject(tabId, css, !announced)) announced = true;
  };
  const redraw = () => void draw().catch(() => (styles = undefined));
  read.timer = setInterval(redraw, REDRAW_MS);
  redraw();
}

export async function hideReading(tabId: number) {
  const read = reads.get(tabId);
  if (!read) return;
  clearInterval(read.timer);
  reads.delete(tabId);
  await inject(tabId, null);
}

/** The member's Stop: whoever reads this tab finds out before it sends. */
export function stopReading(tabId: number) {
  const read = reads.get(tabId);
  if (!read) return;
  read.stopped = true;
  clearInterval(read.timer);
  void inject(tabId, null);
}
