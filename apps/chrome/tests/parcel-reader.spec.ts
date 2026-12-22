import {
  parcelSummary,
  parcelDetails,
  desktopParcelDetails,
  dividedParcelDetails,
} from "./parcel-layout.ts";
import {
  browserEvidenceDestination,
  browserEvidenceRequest,
  browserEvidenceUrlMatches,
  singleParcelExcerpt,
  parcelIdentifierSource,
  verifiedParcelStatus,
} from "@cubby/schemas/browser-repair";
import { expect, test } from "@playwright/test";
import { readEvidenceDocument } from "../src/background-evidence.ts";

// Replay the isolated-world function without packaging or starting a worker.

const target = {
  kind: "carrier_tracking",
  destinationUrl: "https://carrier.example/track?id=999000000001",
  trackingNumber: "999000000001",
} as const;
const read = `(${readEvidenceDocument.toString()})(location.href,${JSON.stringify(target.trackingNumber)},true,${JSON.stringify(parcelIdentifierSource)})`;
test("parcel disclosures stay with the progress indicator", async ({
  page,
}) => {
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

test("replay the visible parcel through the report contract and quote verification", async ({
  page,
}) => {
  const finalUrl = browserEvidenceDestination(target)!.origin;
  const { trackingNumber } = target;
  for (const [label, quote, status, expected] of [
    ["On the way", "On the way", "in_transit", "in_transit"],
    ["Delivered", "Delivered", "delivered", "delivered"],
    ["Carrier status: Delivered", "Delivered", "delivered", "delivered"],
    ["Delivered by Friday", "Delivered", "delivered", null],
    ["Delivered? No", "Delivered", "delivered", null],
    ["Delivered to carrier facility", "Delivered", "delivered", null],
    [
      "Carrier status: Delivered",
      "Carrier status: Delivered",
      "delivered",
      "delivered",
    ],
    ["<a>Not</a> delivered", "delivered", "delivered", null],
    ["Not <b>delivered</b>", "delivered", "delivered", null],
    [
      'Not <span style="display:inline-block">delivered</span>',
      "delivered",
      "delivered",
      null,
    ],
    ["Not\ndelivered", "delivered", "delivered", null],
    ["Undelivered", "delivered", "delivered", null],
    ["Not delivered", "delivered", "delivered", null],
    ["Will be delivered tomorrow", "delivered", "delivered", null],
    ["On the way", "Delivered", "delivered", null],
  ] as const) {
    await page.setContent(
      `<article><div>Tracking ID: <b>${trackingNumber}</b></div><p>${label}</p></article>`,
    );
    const request = browserEvidenceRequest.parse({
      action: "report",
      version: 1,
      run: "RUN-AAAA",
      lease: "00000000-0000-4000-8000-000000000001",
      result: {
        ...(await page.evaluate<ReturnType<typeof readEvidenceDocument>>(read)),
        finalUrl,
      },
    });
    if (request.action !== "report" || request.result.kind !== "parcel_page")
      throw new Error("missing parcel evidence");
    const { result } = request;
    expect(browserEvidenceUrlMatches(target, result.finalUrl)).toBe(true);
    expect(singleParcelExcerpt(result.excerpt, trackingNumber)).toBe(true);
    expect(
      verifiedParcelStatus(result, {
        numberQuote: trackingNumber,
        statusQuote: quote,
        status,
      }),
      label,
    ).toBe(expected);
  }
});

test("the report guard recognizes a postal identifier and refuses a second parcel", async ({
  page,
}) => {
  const postal = {
    kind: "carrier_tracking",
    destinationUrl: "https://postal.example/track?id=AA123456789US",
    trackingNumber: "AA123456789US",
  } as const;
  const finalUrl = browserEvidenceDestination(postal)!.origin;
  const inspect = `(${readEvidenceDocument.toString()})(location.href,${JSON.stringify(postal.trackingNumber)},false,${JSON.stringify(parcelIdentifierSource)})`;
  for (const printed of ["AA123456789US", "AA 123 456 789 US"]) {
    await page.setContent(
      `<article><p>Tracking ID: ${printed}</p><p>In transit</p></article>`,
    );
    const request = browserEvidenceRequest.parse({
      action: "report",
      version: 1,
      run: "RUN-AAAA",
      lease: "00000000-0000-4000-8000-000000000001",
      result: {
        ...(await page.evaluate<ReturnType<typeof readEvidenceDocument>>(
          inspect,
        )),
        finalUrl,
      },
    });
    if (request.action !== "report" || request.result.kind !== "parcel_page")
      throw new Error("missing postal evidence");
    const { excerpt } = request.result;
    expect(
      verifiedParcelStatus(request.result, {
        numberQuote: printed,
        statusQuote: "In transit",
        status: "in_transit",
      }),
    ).toBe("in_transit");
    expect(singleParcelExcerpt(excerpt, postal.trackingNumber)).toBe(true);
    expect(
      singleParcelExcerpt(excerpt + "\nBB123456789US", postal.trackingNumber),
    ).toBe(false);
    expect(
      singleParcelExcerpt(
        target.trackingNumber + "\n" + excerpt,
        target.trackingNumber,
      ),
    ).toBe(false);
  }
});

test("a second postal ID above a separate history blocks disclosure", async ({
  page,
}) => {
  const html = parcelDetails(target.trackingNumber);
  await page.setContent(
    html.replace("Tracking ID", "AA 123 456 789 US<br>Tracking ID"),
  );
  expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
});

test("a parcel header opens its detail, which binds history to the matching facts", async ({
  page,
}) => {
  const id = target.trackingNumber;
  await page.setContent(
    parcelSummary(id) + "<template>" + parcelDetails(id) + "</template>",
  );
  expect(await page.evaluate(read)).toMatchObject({ kind: "expanded" });

  const result =
    await page.evaluate<ReturnType<typeof readEvidenceDocument>>(read);
  expect(result).toMatchObject({
    kind: "parcel_page",
    excerpt: expect.stringContaining("On the way"),
  });
  expect(JSON.stringify(result)).not.toMatch(/Private|Weight/);
  for (const mismatch of [
    parcelSummary("1ZAB12CD34EF56GH78"),
    parcelDetails(id).replace("Tracking number", "Reference number"),
    parcelDetails(id).replace(
      "<button>Copy",
      "<span>999000000002</span><button>Copy",
    ),
  ]) {
    await page.setContent(mismatch);
    expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
  }
  await page.setContent(parcelDetails(id).replace("On the way", "Delivered"));
  const delivered =
    await page.evaluate<ReturnType<typeof readEvidenceDocument>>(read);
  if (delivered.kind !== "parcel_page")
    throw new Error("missing delivered parcel");
  expect(
    verifiedParcelStatus(delivered, {
      numberQuote: id,
      statusQuote: "Delivered",
      status: "delivered",
    }),
  ).toBe("delivered");
  await page.setContent(parcelSummary("999000000002"));
  expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
  await page.setContent(
    parcelDetails(id).replace(
      "Tracking number</td><td>" + id,
      "Tracking number</td><td>999000000002",
    ),
  );
  expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
  await page.setContent(parcelDetails(id, "999000000002"));
  expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
});

test("desktop parcel facts bind a wrapped label to its own adjacent value", async ({
  page,
}) => {
  const id = target.trackingNumber;
  await page.setContent(desktopParcelDetails(id));
  expect(await page.evaluate(read)).toMatchObject({
    kind: "parcel_page",
    excerpt: id + "\nTravel history\nWednesday\nOn the way",
  });
  for (const html of [
    desktopParcelDetails(id, "999000000002"),
    desktopParcelDetails(id).replace("Ship date", "Tracking number"),
    desktopParcelDetails(id).replace("TRACKING NUMBER", "Reference"),
    desktopParcelDetails(id).replace("On the way", "<form>Private</form>"),
  ]) {
    await page.setContent(html);
    expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
  }
});

test("read the rendered event range across unrelated layout wrappers", async ({
  page,
}) => {
  const id = target.trackingNumber;
  const detail = `<div><button>Back</button><div>Tracking ID:</div><div>${id}</div><button>Copy</button></div>
<main><div>Private destination</div><h2>Travel history</h2>
<div><div>Wednesday</div><div>On the way</div><div hidden>Delivered</div></div>
<h2>Shipment facts</h2><p>Shipment overview</p>
<div><p>TRACKING NUMBER</p><p>${id}</p></div></main>`;
  await page.setContent(detail);
  expect(await page.evaluate(read)).toMatchObject({
    kind: "parcel_page",
    excerpt: id + "\nTravel history\nWednesday\nOn the way",
  });
  for (const html of [
    desktopParcelDetails(id).replace(
      "<div><h2>Shipment facts",
      '<div role="region">Delivered</div><div><h2>Shipment facts',
    ),
    detail.replace("Wednesday", '<div role="region">Other parcel</div>'),
    detail.replace(id, "999000000002"),
    detail.replace("Wednesday", "<aside>Private</aside>"),
    detail.replace("Wednesday", "Tracking number 999000000002"),
    detail.replace("TRACKING NUMBER", "Reference"),
    detail.replace("Wednesday", "<h2>Travel history</h2>"),
  ]) {
    await page.setContent(html);
    expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
  }
});

test("paired history preserves inline negation and single-card fallback", async ({
  page,
}) => {
  const id = target.trackingNumber;
  await page.setContent(
    desktopParcelDetails(id).replace("On the way", "Not <b>Delivered</b>"),
  );
  const result =
    await page.evaluate<ReturnType<typeof readEvidenceDocument>>(read);
  if (result.kind !== "parcel_page") throw new Error("missing event");
  expect(
    verifiedParcelStatus(result, {
      numberQuote: id,
      statusQuote: "Delivered",
      status: "delivered",
    }),
  ).toBeNull();
  await page.setContent(
    `<main><h2>Tracking history</h2><div>${id}</div><div>On the way</div></main>`,
  );
  expect(await page.evaluate(read)).toMatchObject({
    kind: "parcel_page",
    excerpt: expect.stringContaining("On the way"),
  });
});

test("horizontal rules separate sections without adding evidence", async ({
  page,
}) => {
  const detail = dividedParcelDetails(target.trackingNumber);
  await page.setContent(detail);
  expect(await page.evaluate(read)).toMatchObject({
    kind: "parcel_page",
    excerpt: target.trackingNumber + "\nTravel history\nWednesday\nOn the way",
  });
  await page.setContent(detail.replace("<event-list>", "<hr><event-list>"));
  expect(await page.evaluate(read)).toMatchObject({ kind: "refused" });
  for (const gap of [
    "<article>Delivered</article>",
    "<aside>Private</aside>",
    '<div role="separator">Delivered</div>',
  ]) {
    await page.setContent(detail.replace("<hr><hr>", "<hr>" + gap + "<hr>"));
    expect(await page.evaluate(read)).toMatchObject({
      kind: "refused",
      disclosureIssue: "History and facts are separated",
    });
  }
});

test("only the active progress step can supply a parcel status on a new site", async ({
  page,
}) => {
  const id = target.trackingNumber;
  const controls = "<button>Change delivery</button>";
  const status = '<li aria-current="step">On the way</li>';
  const markup = (steps: string) =>
    "<main><p>Tracking number: " +
    id +
    "</p><ol>" +
    steps +
    "</ol>" +
    controls +
    "</main>";
  await page.setContent(
    markup("<li>Label created</li>" + status + "<li>Delivered</li>"),
  );
  const result =
    await page.evaluate<ReturnType<typeof readEvidenceDocument>>(read);
  if (result.kind !== "parcel_page") throw new Error("Missing status evidence");
  expect(
    verifiedParcelStatus(result, {
      numberQuote: id,
      statusQuote: "Delivered",
      status: "delivered",
    }),
  ).toBeNull();
  expect(
    verifiedParcelStatus(result, {
      numberQuote: id,
      statusQuote: "On the way",
      status: "in_transit",
    }),
  ).toBe("in_transit");
  expect(result.excerpt).not.toMatch(/Change delivery|Label created|Delivered/);
  for (const steps of [
    status + '<li aria-current="step">Delivered</li>',
    "<li>On the way</li><li>Delivered</li>",
  ]) {
    await page.setContent(markup(steps));
    const ambiguous =
      await page.evaluate<ReturnType<typeof readEvidenceDocument>>(read);
    if (ambiguous.kind === "parcel_page")
      expect(
        verifiedParcelStatus(ambiguous, {
          numberQuote: id,
          statusQuote: "Delivered",
          status: "delivered",
        }),
      ).toBeNull();
  }
});

test("an older client cannot verify a future milestone from a progress list", () => {
  const trackingNumber = target.trackingNumber;
  expect(
    verifiedParcelStatus(
      { trackingNumber, excerpt: trackingNumber + "\nOn the way\nDelivered" },
      {
        numberQuote: trackingNumber,
        statusQuote: "Delivered",
        status: "delivered",
      },
    ),
  ).toBeNull();
});
