import type { BillingStop } from "@cubby/schemas/browser-companion";

/**
 * Finds the one button to the next page of the page's table. With `press`, says
 * whether pressing it brought other rows, at the same address, that stayed, or
 * why not. Self-contained, to be injected.
 */
export async function turnPage(
  press: boolean,
  expectedUrl: string,
  expectedTimeOrigin: number | null,
): Promise<"found" | "turned" | BillingStop> {
  if (location.href !== expectedUrl) return "address";
  if (
    expectedTimeOrigin !== null &&
    performance.timeOrigin !== expectedTimeOrigin
  )
    return "lost";
  const CELLS = "td,th,[role$=cell],[role$=header]";
  const shown = (element: Element) =>
    !element.closest("[inert],[aria-hidden=true]") &&
    element.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    });
  const namesOf = (button: HTMLElement) =>
    [button.ariaLabel, button.innerText].flatMap((text) =>
      text?.trim() ? text.trim().toLowerCase() : [],
    );
  const buttons = [...document.querySelectorAll("button")].filter(shown);
  /** Next to a page number or another such button, and to nothing else. */
  const isAmongPages = (button: HTMLElement) => {
    let group = button.parentElement;
    while (group && group !== document.body) {
      const others = buttons.filter(
        (one) => one !== button && group!.contains(one),
      );
      // Text of its own, since neighbors without a gap would read as one word.
      const texts = [group, ...group.querySelectorAll("*")]
        .filter(shown)
        .flatMap((element) => [...element.childNodes])
        .map((node) => (node instanceof Text ? node.data : ""));
      const text = [...texts, ...others.flatMap(namesOf)].join(" ");
      const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
      const isPaging = /^(?:previous|prev|next|first|last|pages?|of|\d+)$/u;
      if (!words.every((word) => isPaging.test(word))) return false;
      if (others.length || words.some((word) => /\d/u.test(word))) return true;
      group = group.parentElement;
    }
    return false;
  };
  const [button, another] = buttons.filter(
    (one) =>
      /^(?:next(?: page)?\n?)+$/u.test(namesOf(one).join("\n")) &&
      !one.matches(
        ":disabled,[aria-disabled=true],[form],[formaction],[popovertarget],[aria-haspopup]",
      ) &&
      !one.closest("a,form,dialog,[role$=dialog],[contenteditable]") &&
      isAmongPages(one),
  );
  if (!button || another) return "no_button";
  if (!press) return "found";

  /** The rows in view that have several cells, or nothing while they load. */
  const rows = () =>
    document.querySelector("table [aria-busy=true],table[aria-busy=true]")
      ? []
      : [...document.querySelectorAll("tr,[role=row]")]
          .filter(shown)
          .map((row) =>
            [...row.querySelectorAll<HTMLElement>(CELLS)]
              .map((cell) => cell.innerText.trim())
              .filter(Boolean),
          )
          .filter((cells) => cells.length > 1);
  const before = rows().join("\n");
  const { href } = location;
  let last = before;
  const until = Date.now() + 20_000;
  button.click();
  for (let still = 0, idle = 0; Date.now() < until;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (location.href !== href) return "address";
    const now = rows();
    still = now.join("\n") === last ? still + 1 : 0;
    last = now.join("\n");
    if (last !== before && now.length > 1 && still > 2) return "turned";
    // The old rows and a button to press again: nothing is loading.
    const isIdle =
      last === before && !button.matches(":disabled,[aria-disabled=true]");
    idle = isIdle ? idle + 1 : 0;
    if (idle > 40) return "same_rows";
  }
  return "no_rows";
}
