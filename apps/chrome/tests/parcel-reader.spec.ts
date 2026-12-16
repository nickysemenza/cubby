import { expect, test } from "@playwright/test";
import { readEvidenceDocument } from "../src/background-evidence.ts";

// Replay the isolated-world function without packaging or starting a worker.
test("parcel disclosures stay with the progress indicator", async ({
  page,
}) => {
  const target = {
    kind: "carrier_tracking",
    carrier: "fedex",
    trackingNumber: "999000000001",
  };
  const read = `(${readEvidenceDocument.toString()})(location.href,${JSON.stringify(target)},false,true,true)`;
  const copy = '<button aria-label="Copy tracking number">Copy</button>';
  const progress =
    '<progress value="1" max="3"></progress><p>Label created On the way Delivered</p>';
  const details =
    '<button onclick="document.body.dataset.opened=1">View more details</button>';
  const header = `<section>${copy}</section>`;
  const split = `${header}<section>${progress}${details}</section>`;
  for (const [name, body, allowed] of [
    ["single", copy + progress + details, true],
    ["account", copy + progress + "<aside>" + details + "</aside>", false],
    ["duplicate", split + details, false],
    [
      "separate action",
      header +
        "<section>" +
        progress +
        "</section><section>Account" +
        details +
        "</section>",
      false,
    ],
    [
      "form",
      header +
        "<section>" +
        progress +
        "<form>" +
        details +
        "</form></section>",
      false,
    ],
    [
      "other action",
      header +
        "<section>" +
        progress +
        "<button>Manage</button>" +
        details +
        "</section>",
      false,
    ],
    [
      "nested account",
      header +
        "<section>" +
        progress +
        "<div>Account settings " +
        details +
        "</div></section>",
      false,
    ],
    [
      "wrapped action",
      header +
        "<section>" +
        progress +
        "<div>" +
        details +
        "<button>Manage</button></div></section>",
      true,
    ],
    ["split", split, true],
  ] as const) {
    await page.setContent(`<main>${body}</main>`);
    expect(await page.evaluate(read), name).toMatchObject({
      kind: allowed ? "expanded" : "refused",
    });
    expect(await page.locator("body").getAttribute("data-opened"), name).toBe(
      allowed ? "1" : null,
    );
  }
});
