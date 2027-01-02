/** Small page helpers shared by Capture's answer and its settings. */
import type { ExtensionState } from "./state.ts";

export const byId = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: { className?: string; text?: string } = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;
  return node;
}

export function link(href: string, text: string, className = "entity-link") {
  const anchor = element("a", { className, text });
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noreferrer";
  return anchor;
}

export function button(
  text: string,
  onClick: () => void,
  className = "secondary",
  signal?: AbortSignal,
) {
  const node = element("button", { className, text });
  node.type = "button";
  node.addEventListener("click", onClick, signal ? { signal } : {});
  return node;
}

/** `one` or `many`, with `#` as the number, or 0 for none. */
const plurals = new Intl.PluralRules("en-US");
const numbers = new Intl.NumberFormat("en-US");
export const count = (value: number, one: string, many: string) =>
  value &&
  (plurals.select(value) === "one" ? one : many).replace(
    "#",
    numbers.format(value),
  );

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
export const money = (amount: number | null | undefined) =>
  amount == null || !Number.isFinite(amount) ? null : usd.format(amount);

const dateFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
});
export function shortDate(value: string | null) {
  if (!value) return null;
  const date = new Date(
    /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value + "T12:00" : value,
  );
  return Number.isNaN(date.getTime()) ? null : dateFormat.format(date);
}

export function showError(message: string | null) {
  const banner = byId("connect-error-banner");
  const error = byId("connect-error");
  banner.hidden = message === null;
  error.hidden = message === null;
  error.textContent = message ?? "";
}

/** The tab Capture describes: the active one, unless it is private or ours. */
export async function currentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    !tab?.url ||
    tab.incognito ||
    tab.url.startsWith(chrome.runtime.getURL(""))
  )
    return null;
  return tab;
}

/** Names the account and browser a page was read for. */
export function connectionKeyOf(
  connection: ExtensionState["connection"],
  grantId?: string | null,
): string | null {
  if (!connection || connection.refusedAt || connection.signedOut) return null;
  return `${connection.origin}|${connection.installationId}|${grantId ?? ""}`;
}
