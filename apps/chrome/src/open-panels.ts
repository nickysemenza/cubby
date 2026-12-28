/**
 * Opens the closed parts of a page that can hold what an order bought: its
 * folded packages, "Show 3 more items" and receipt breakdowns.
 *
 * Only for a tab that Cubby opened and nobody is looking at. It never touches
 * a form, a menu, a dialog or the site's own header and footer, and it presses
 * a button only for what it shows. Self-contained so Chrome can inject it.
 *
 * `opened` names each one for the Run's record. `waiting` says that a pressed
 * button has shown nothing yet.
 */
export function openPanels(expectedUrl: string) {
  const outcome = { opened: [] as string[], waiting: false };
  if (location.href !== expectedUrl) return outcome;
  const LIMIT = 40;
  const OUTSIDE =
    "header:not(:is(main,article) *),nav,footer,aside,form:not(:has(h1,main)),dialog,[role=banner],[role=navigation],[role=contentinfo],[role=search],[role=menu],[role=menubar],[role=listbox],[role=dialog],[role=alertdialog],[role=tooltip],[aria-modal=true],:is([aria-hidden=true],[inert]):not(:has(h1,main)),[contenteditable]";
  const ACTION =
    /\b(?:sign|log)\s*(?:in|out|off|up)\b|\b(?:cancel\w*|returns?|refunds?|replace|exchange|delete|remove|re-?order|buy|purchase\s+again|cart|basket|bag|add|check\s*out|submit|confirm|approve|subscri\w+|pay|save|send|write|reviews?|rate|reset|chat|contact|edit|change|update|share|tip|archive|hide|problem|issues?|help|feedback|messages?|gift|renew|refill|membership|download|print|accept|agree|enroll|join|redeem|apply|track)\b/iu;
  const SHOWS =
    /\b(?:items?|products?|orders?|packages?|parcels?|shipments?|deliver(?:y|ies)|receipts?|invoices?|details?|summary|charges|breakdown|more|all)\b/iu;
  // A button with no stated panel must say that it shows the rest of a list.
  // A bare "View all" often leaves the page.
  const SHOWS_REST =
    /^(?:show|view|see|load|display)\s+(?:more|the\s+rest|(?:all\s+)?\d+|all\s+(?:items|products|packages|details))\b/iu;
  const words = (value: string | null | undefined) =>
    (value ?? "").replace(/\s+/gu, " ").trim();
  const record = (name?: string) =>
    outcome.opened.push(words(name).slice(0, 80) || "Details");
  const seen = (element: Element) =>
    element.checkVisibility({ visibilityProperty: true });
  const inside = (element: Element) => {
    for (let at: Element | null = element; at;) {
      if (at.closest(OUTSIDE)) return false;
      const root = at.getRootNode();
      at = root instanceof ShadowRoot ? root.host : null;
    }
    return true;
  };
  const MONEY = /[$€£¥]\s?\d|\d[.,]\d{2}\b/u;
  /** A line's own name or photo can be the button that opens its details. */
  const besidePrice = (button: Element) => {
    let around = button.parentElement;
    for (let up = 0; around && up < 3; up++, around = around.parentElement) {
      if (around.matches("main,body,article,h1")) return false;
      const text = around.textContent;
      if (MONEY.test(text)) return text.length <= 600;
    }
    return false;
  };
  const roots: ParentNode[] = [document];
  for (let i = 0; i < roots.length; i++)
    for (const element of roots[i]!.querySelectorAll("*"))
      if (element.shadowRoot) roots.push(element.shadowRoot);
  const find = <T extends Element>(selector: string) =>
    roots.flatMap((root) => [...root.querySelectorAll<T>(selector)]);

  // The browser opens these itself. No press, so no script decides what runs.
  for (const details of find<HTMLDetailsElement>("details:not([open])")) {
    if (outcome.opened.length >= LIMIT) break;
    if (!seen(details) || !inside(details)) continue;
    // Members of one group close each other.
    details.removeAttribute("name");
    details.open = true;
    record(details.querySelector("summary")?.innerText);
  }
  const size = () => document.body.innerText.length;
  for (const button of find<HTMLElement>("button,[role=button]")) {
    if (outcome.opened.length >= LIMIT) break;
    const label = words(button.innerText);
    const name = words(`${label} ${button.ariaLabel ?? ""} ${button.title}`);
    const popup = button.getAttribute("aria-haspopup") ?? "false";
    if (
      !name ||
      name.length > 200 ||
      ACTION.test(name) ||
      popup !== "false" ||
      (button instanceof HTMLButtonElement &&
        button.form &&
        button.type !== "button") ||
      button.matches(
        "a[href],:disabled,[aria-disabled=true],[role=combobox],[role=tab],[role=switch],[role=checkbox]",
      ) ||
      !seen(button) ||
      !inside(button)
    )
      continue;
    const closed = button.getAttribute("aria-expanded") === "false";
    const id = button.getAttribute("aria-controls");
    const panel = id
      ? (button.getRootNode() as Document | ShadowRoot).getElementById(id)
      : null;
    if (panel && (!inside(panel) || panel.querySelector("form,input,select")))
      continue;
    const holdsItems =
      !!panel?.querySelector("img") || MONEY.test(panel?.textContent ?? "");
    if (
      !(closed && (holdsItems || SHOWS.test(name) || besidePrice(button))) &&
      !SHOWS_REST.test(label)
    )
      continue;
    const before = size();
    button.click();
    record(label || name);
    if (location.href !== expectedUrl) break;
    outcome.waiting ||= size() <= before;
  }
  return outcome;
}
