import type { BrowserEvidenceResult } from "@cubby/schemas/browser-evidence";

import { BROWSER_TARGET } from "./capture-origins.ts";

// Claims and reports require a Chrome extension Origin. Safari's native
// bridge has no browser Origin and can still poll for regular Pi commands.
export const supportsBrowserEvidence = BROWSER_TARGET === "chrome";

type DomRead =
  | { kind: "expanded" }
  | { kind: "parcel_page"; trackingNumber: string; excerpt: string }
  | (Extract<BrowserEvidenceResult, { kind: "refused" }> & {
      accessIssue?: string;
      disclosureIssue?: string;
      parcelIssue?: "missing" | "multiple" | "different";
    });

/** Runs in Chrome's isolated world. Check the route inside this document
 * before reading it, then read only the explicitly approved evidence. */
export async function readEvidenceDocument(
  expectedUrl: string,
  id: string,
  allowDisclosure = false,
  identifierSource?: string,
): Promise<DomRead> {
  const documentUrl = location.href;
  const actual = new URL(documentUrl);
  const expected = new URL(expectedUrl);
  actual.searchParams.sort();
  expected.searchParams.sort();
  if (actual.href !== expected.href)
    return { kind: "refused", reason: "redirect" };

  const show = (element: Element) =>
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === "visible";
  function accessIssue() {
    if (
      /\b(?:access denied|robot check|verify you are human|sign in)\b/iu.test(
        document.title,
      )
    )
      return "The page title indicates a sign-in or challenge";
    for (const el of document.querySelectorAll(
      "input[type='password'], input[autocomplete~='one-time-code' i], iframe[src*='captcha' i]",
    )) {
      if (
        !show(el) ||
        !el.getBoundingClientRect().width ||
        !el.getBoundingClientRect().height
      )
        continue;
      // The attribution badge is present throughout a site. A separate
      // interactive challenge frame, dialog or login still stops the read.
      if (
        el instanceof HTMLIFrameElement &&
        el.closest(".grecaptcha-badge") &&
        !el.closest("dialog,[role=dialog],[aria-modal=true]") &&
        URL.canParse(el.src, document.baseURI)
      ) {
        const frame = new URL(el.src, document.baseURI);
        if (
          /\/recaptcha\/(?:api2|enterprise)\/anchor$/u.test(frame.pathname) &&
          frame.searchParams.get("size") === "invisible"
        )
          continue;
      }
      return el instanceof HTMLIFrameElement
        ? "Verification frame visible"
        : "Sign-in form visible";
    }
    // Checkpoints can be hosted on any approved origin.
    if (
      document.querySelector(
        "form[action*='/checkpoint/' i], a[href*='/checkpoint/continue' i], form[action*='captcha' i], input[id*='captcha' i], img[id*='captcha' i], input[id*='otpcode' i]",
      )
    )
      return "Account checkpoint";
    return undefined;
  }
  const issue = accessIssue();
  if (issue)
    return { kind: "refused", reason: "challenge", accessIssue: issue };

  const readParcel = (): DomRead => {
    // Find the visible parcel, independent of the carrier's classes and route.
    // Send one bounded result block, never the document, form values or links.
    const exact = new RegExp(
      "(?<![A-Z0-9])" + id.split("").join("[\\s-]*") + "(?![A-Z0-9])",
      "iu",
    );
    // A progress widget prints future milestones as if they were facts.
    // Only its one visible current step is a usable observation.
    const progressSteps = (root: HTMLElement) => {
      const skipped: Element[] = [];
      const selector = 'ol,ul,[role="list"]';
      const lists = [...root.querySelectorAll<HTMLElement>(selector)];
      if (root.matches(selector)) lists.unshift(root);
      for (const list of lists) {
        const items = [
          ...list.querySelectorAll<HTMLElement>(
            ':scope > li,:scope > [role="listitem"]',
          ),
        ].filter(show);
        const current = items.filter((item) =>
          item.matches('[aria-current="step"],[aria-current="true"]'),
        );
        if (
          !current.length &&
          !items.some((item) =>
            /^delivered[.!]?$/iu.test(item.innerText.trim()),
          )
        )
          continue;
        if (current.length !== 1 || items.length < 2) return null;
        for (const item of items) if (item !== current[0]) skipped.push(item);
      }
      return skipped;
    };
    // Some detail views put the identity in the title and repeat it in
    // a facts table. Keep the adjacent event section, not the entire page.
    const readSeparateHistory = (): DomRead | undefined => {
      const missing = (disclosureIssue: string): DomRead => ({
        kind: "refused",
        reason: "unavailable",
        parcelIssue: "missing",
        disclosureIssue,
      });
      const headings = [
        ...document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,[role=heading]"),
      ].filter(show);
      const histories = headings.filter((h) =>
        /^(?:travel|tracking|shipment) history$/iu.test(h.innerText.trim()),
      );
      const history = histories[0];
      if (!history) return;
      if (histories.length !== 1) return missing("Multiple tracking histories");
      const facts = headings[headings.indexOf(history) + 1];
      if (
        !facts ||
        !/^(?:shipment|package) (?:facts|details)$/iu.test(
          facts.innerText.trim(),
        )
      )
        return;
      // Locate sibling sections by their headings, regardless of wrapper depth.
      // Flat layouts have a single event list between the two headings.
      let branch: HTMLElement = history;
      while (branch.parentElement && !branch.parentElement.contains(facts))
        branch = branch.parentElement;
      const flat = branch === history;
      const nextVisible = (el: Element) => {
        let next = el.nextElementSibling;
        while (next && !show(next) && !next.textContent?.trim())
          next = next.nextElementSibling;
        return next;
      };
      const events = flat ? nextVisible(history) : branch;
      let details = events && nextVisible(events);
      // Only cross dividers after identifying the event list.
      while (details?.matches("hr") && !details.textContent?.trim())
        details = nextVisible(details);
      if (
        !(events instanceof HTMLElement) ||
        !(details instanceof HTMLElement) ||
        !details.contains(facts) ||
        !show(events)
      )
        return missing("History and facts are separated");
      const excluded =
        "form,nav,aside,footer,header,input,textarea,[contenteditable],article,[role=region],[role=article]";
      if (events.matches(excluded) || events.querySelector(excluded))
        return missing("History includes another panel");
      // Split inline text at element boundaries so a Copy button cannot
      // become part of the identifier. Only the history is sent for review.
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
      );
      const before: string[] = [],
        after: string[] = [];
      const factsBlock = details === facts ? facts.parentElement : details;
      const nextHeading = headings[headings.indexOf(facts) + 1];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent?.trim();
        const el = node.parentElement;
        if (
          !text ||
          !el ||
          !show(el) ||
          el.closest("script,style,noscript,textarea,[contenteditable]")
        )
          continue;
        if (
          history.compareDocumentPosition(node) &
          Node.DOCUMENT_POSITION_PRECEDING
        )
          before.push(text);
        else if (nextHeading?.contains(node)) break;
        else if (
          factsBlock?.contains(node) &&
          facts.compareDocumentPosition(node) &
            Node.DOCUMENT_POSITION_FOLLOWING &&
          !el.closest("aside,footer,form,nav,article")
        )
          after.push(text);
      }
      if (!identifierSource)
        return missing("Cannot check other parcel identifiers");
      const anotherParcel = new RegExp(identifierSource, "iu");
      const bound = (parts: string[]) => {
        const text = parts.join("\n");
        const labels = [
          ...text.matchAll(/^tracking\s+(?:id|number)\b\s*:?\s*/gimu),
        ];
        const label = labels[0];
        if (labels.length !== 1 || !label) return false;
        const value = text.slice(label.index + label[0].length);
        return (
          value.match(exact)?.index === 0 &&
          !anotherParcel.test(text.replace(exact, ""))
        );
      };
      if (!bound(before)) return missing("Check the tracking ID above history");
      if (!bound(after))
        return missing("Check the tracking number in shipment facts");
      const skipped = progressSteps(events);
      if (!skipped || skipped.length)
        return missing("History includes a progress list");
      const excerpt =
        (flat ? history.innerText.trim() + "\n" : "") + events.innerText.trim();
      if (
        excerpt.length <= history.innerText.trim().length ||
        excerpt.length + id.length + 1 > 6000 ||
        anotherParcel.test(excerpt)
      )
        return missing("History is incomplete or ambiguous");
      return {
        kind: "parcel_page",
        trackingNumber: id,
        excerpt: id + "\n" + excerpt,
      };
    };
    const separate = readSeparateHistory();
    if (separate) return separate;
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
    );
    let block: HTMLElement | null = null;
    let excerpt = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!exact.test(node.textContent ?? "")) continue;
      const el = node.parentElement;
      if (
        !el ||
        !show(el) ||
        !exact.test(el.innerText) ||
        el.closest("header,nav,footer,form,textarea,[contenteditable]")
      )
        continue;
      let candidate: HTMLElement | null = el;
      while (candidate && candidate !== document.body) {
        const text = candidate.innerText.trim();
        if (
          text.length > 6000 ||
          candidate.querySelector(
            "input[type=password],textarea,[contenteditable],header,footer,nav,form,article,[role=article],[role=navigation],[role=contentinfo]",
          )
        )
          break;
        // Copy and subscription controls next to the identifier aren't
        // evidence. Look for the first enclosing result with body text.
        const skipped = progressSteps(candidate);
        if (!skipped) return { kind: "refused", reason: "unavailable" };
        const content = document.createTreeWalker(
          candidate,
          NodeFilter.SHOW_TEXT,
        );
        let body = "";
        const visible: string[] = [];
        let lastBlock: Element | null = null;
        for (let part = content.nextNode(); part; part = content.nextNode()) {
          const parent = part.parentElement;
          const value = part.textContent?.trim();
          if (!value || !parent || !show(parent)) continue;
          if (skipped.some((item) => item.contains(parent))) continue;
          const control = parent.closest<HTMLElement>(
            'a,button,[role="button"]',
          );
          if (
            control &&
            /^(?:copy|share|back|add to|subscribe|remove|change delivery)\b/iu.test(
              control.innerText.trim(),
            )
          )
            continue;
          // Inline controls can touch the identifier in innerText. Preserve
          // text-node boundaries so a Copy button cannot change the number.
          // Keep inline fragments together so a clipped quote cannot turn
          // “Not <b>delivered</b>” into a standalone delivery.
          let line = parent;
          while (
            line !== candidate &&
            line.parentElement &&
            /^(?:inline|contents)/u.test(getComputedStyle(line).display)
          )
            line = line.parentElement;
          const fragment = value.replace(/\s+/gu, " ");
          if (lastBlock === line) visible[visible.length - 1] += " " + fragment;
          else visible.push(fragment);
          lastBlock = line;
          body += " " + value;
        }
        if (
          body.replace(exact, "").replace(/tracking (number|id)|[\s:#-]/giu, "")
            .length >= 6 &&
          candidate.children.length >= 2
        ) {
          if (
            block?.contains(candidate) ||
            (block && candidate.contains(block))
          )
            break;
          if (block)
            return {
              kind: "refused",
              reason: "unavailable",
              parcelIssue: "multiple",
            };
          block = candidate;
          excerpt = visible.join("\n");
          break;
        }
        if (candidate.matches("article,li,main,[role=article]")) break;
        candidate = candidate.parentElement;
      }
    }
    // Some summaries paint a number without exposing it as text. Open one
    // unambiguous tracking disclosure, then reauthorize the resulting page.
    let disclosureIssue: string | undefined;
    const openTrackingDetails = () => {
      const controls = [
        ...document.querySelectorAll<HTMLElement>('button,[role="button"]'),
      ].filter(show);
      const label = (el: HTMLElement) =>
        (el.getAttribute("aria-label") || el.innerText || el.title)
          .replace(/\s+/gu, " ")
          .trim();
      const copies = controls.filter((el) =>
        /^copy tracking (?:number|id)$/iu.test(label(el)),
      );
      const details = controls.filter((el) =>
        /^(?:view|show) (?:more |tracking |shipment |package )?details$/iu.test(
          label(el),
        ),
      );
      const [button] = details;
      const [copy] = copies;
      const boundary =
        "main,article,section,aside,li,[role=region],[role=article]";
      const bars = [
        ...document.querySelectorAll("progress,[role=progressbar]"),
      ].filter(show);
      const [bar] = bars;
      if (
        !bar ||
        !copy ||
        !button ||
        bars.length !== 1 ||
        copies.length !== 1 ||
        details.length !== 1
      ) {
        disclosureIssue = !copy
          ? "No tracking control"
          : !bar
            ? "No visible progress"
            : !button
              ? "No details control"
              : "Several tracking controls";
        return false;
      }
      disclosureIssue = "Details outside a single tracking panel";
      let panel = bar.parentElement;
      while (panel && !panel.contains(copy) && !panel.matches(boundary))
        panel = panel.parentElement;
      // The identity can be a separate summary immediately before progress.
      // Keep the action in the progress region and never climb into an
      // adjacent account panel to find it.
      if (!panel || panel === document.body) return false;
      const region = bar.closest(boundary);
      const summary = region?.previousElementSibling;
      const printed = copy.innerText
        .trim()
        .replace(/^#/u, "")
        .replace(/[\s-]/gu, "")
        .toUpperCase();
      if (/\d|^1Z/u.test(printed) && printed !== id) {
        disclosureIssue = "Different tracking number in summary";
        return false;
      }
      const together =
        panel.contains(copy) &&
        panel.contains(button) &&
        button.closest(boundary) === copy.closest(boundary);
      // A nested action group can start a different task even without a
      // semantic region. Only accept an unlabeled wrapper around the action.
      let group = button;
      while (group.parentElement && !group.parentElement.contains(bar))
        group = group.parentElement;
      const prefix = document.createRange();
      prefix.setStartBefore(group);
      prefix.setEndBefore(button);
      if (prefix.toString().trim()) return false;
      const split =
        region &&
        summary?.contains(copy) &&
        !summary.matches("aside,li") &&
        !region.matches("aside,li") &&
        !exact.test(summary.textContent ?? "") &&
        [...region.querySelectorAll("button,a,input,[role=button]")].find(
          (el) =>
            show(el) &&
            bar.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING,
        ) === button;
      if (
        (together || split) &&
        button.closest(boundary) === region &&
        (!exact.test(panel.innerText) ||
          (printed === id &&
            panel.contains(copy) &&
            copy.closest("header") &&
            panel.innerText.split(exact).length === 2)) &&
        !button.closest(
          "a,form,header,footer,nav,[contenteditable],[aria-disabled=true],[aria-expanded=true]",
        ) &&
        !button.matches(":disabled,[form],[formaction],[popovertarget]") &&
        (!button.innerText.trim() ||
          label(button).toLowerCase() === button.innerText.trim().toLowerCase())
      ) {
        button.click();
        return true;
      }
      return false;
    };
    if (!block && allowDisclosure && openTrackingDetails())
      return { kind: "expanded" };
    if (!block || excerpt.length > 6000)
      return {
        kind: "refused",
        reason: "unavailable",
        parcelIssue: "missing",
        disclosureIssue,
      };
    return { kind: "parcel_page", trackingNumber: id, excerpt };
  };
  return readParcel();
}
