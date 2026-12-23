/**
 * Whether the page has one button to the next page of its table. With `press`,
 * whether pressing it brought other rows, at the same address, that stayed.
 * Self-contained, to be injected.
 */
export async function turnPage(press: boolean) {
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
  if (!button || another) return false;
  if (!press) return true;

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
  button.click();
  for (let waited = 0, still = 0; waited < 4_000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (location.href !== href) return false;
    const now = rows();
    still = now.join("\n") === last ? still + 1 : 0;
    last = now.join("\n");
    if (last !== before && now.length > 1 && still > 2) return true;
  }
  return false;
}
