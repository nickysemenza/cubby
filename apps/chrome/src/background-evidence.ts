import type {
  BrowserEvidenceResult,
  BrowserEvidenceTarget,
  BrowserTrackingStatus,
} from "@cubby/schemas/browser-repair";

type DomRead =
  | { kind: "profile"; identity: string }
  | {
      kind: "order";
      identity: string;
      orderFound: boolean;
      nextPageUrl: string | null;
    }
  | { kind: "tracking"; trackingNumber: string; status: BrowserTrackingStatus }
  | Extract<BrowserEvidenceResult, { kind: "refused" }>;

/** Runs in Chrome's isolated world. Check the route inside this document
 * before reading it, then read only the explicitly approved evidence. */
export async function readEvidenceDocument(
  expectedUrl: string,
  target: BrowserEvidenceTarget | { kind: "enroll_order" },
): Promise<DomRead> {
  const documentUrl = location.href;
  const actual = new URL(documentUrl);
  const expected = new URL(expectedUrl);
  actual.searchParams.sort();
  expected.searchParams.sort();
  if (actual.href !== expected.href)
    return { kind: "refused", reason: "redirect" };

  const amazon = expected.origin === "https://www.amazon.com";
  const hasChallenge = () =>
    /\b(?:access denied|robot check|verify you are human|sign in)\b/iu.test(
      document.title,
    ) ||
    !!document.querySelector(
      "form[action*='signin'] input[type='password'], iframe[src*='captcha']",
    ) ||
    (amazon &&
      !!document.querySelector(
        "form[action*='/errors/validateCaptcha'], #captchacharacters, #auth-captcha-image, #auth-mfa-otpcode, #ap_password",
      ));
  if (hasChallenge()) return { kind: "refused", reason: "challenge" };

  const show = (element: Element) =>
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === "visible";

  if (target.kind === "missing_order" || target.kind === "enroll_order") {
    // The signed-in account menu owns the stable profile link. Names and
    // customer links elsewhere in the document never establish identity.
    const readAccountIds = () =>
      new Set(
        [
          ...document.querySelectorAll<HTMLAnchorElement>(
            amazon
              ? "#nav-al-your-account a[href], a#nav-link-accountList[href]"
              : "#gh-eb-My a[href], #gh-ug a[href], #gh-ug-flex a[href]",
          ),
        ].flatMap((anchor) => {
          const url = URL.parse(anchor.href);
          if (url?.origin !== expected.origin || url.username || url.password)
            return [];
          const id = amazon
            ? /^\/gp\/profile\/(amzn1\.account\.[A-Z0-9]{10,64})\/?$/u.exec(
                url.pathname,
              )?.[1]
            : /^\/usr\/([a-z0-9_.-]{3,64})\/?$/iu
                .exec(url.pathname)?.[1]
                ?.toLowerCase();
          return id ? [id] : [];
        }),
      );
    const accounts = readAccountIds();
    const [account] = accounts;
    if (!account || accounts.size !== 1)
      return { kind: "refused", reason: "identity" };
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${amazon ? "amazon" : "ebay"}:${account}`),
    );
    const identity = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    if (location.href !== documentUrl)
      return { kind: "refused", reason: "redirect" };
    if (hasChallenge()) return { kind: "refused", reason: "challenge" };
    const current = readAccountIds();
    if (
      (target.kind === "missing_order" &&
        identity !== target.accountIdentityDigest) ||
      current.size !== 1 ||
      !current.has(account)
    )
      return { kind: "refused", reason: "identity" };

    if (target.kind === "enroll_order")
      return amazon || expected.origin === "https://www.ebay.com"
        ? { kind: "profile", identity }
        : { kind: "refused", reason: "identity" };
    if (amazon) {
      const history = document.querySelector(
        "main, [role='main'], #ordersContainer",
      );
      if (
        !history ||
        ![...history.querySelectorAll("h1,h2")].some(
          (heading) =>
            show(heading) &&
            /^your orders$/iu.test(heading.textContent?.trim() ?? ""),
        )
      )
        return { kind: "refused", reason: "unavailable" };
      // Match inside the isolated world. Never navigate to a guessed order.
      const match = [
        ...history.querySelectorAll<HTMLAnchorElement>("a[href]"),
      ].some((link) => {
        const detail = URL.parse(link.href);
        return (
          show(link) &&
          detail?.origin === expected.origin &&
          detail.pathname === "/your-orders/order-details" &&
          detail.searchParams.getAll("orderID").length === 1 &&
          detail.searchParams.get("orderID") === target.orderNumber
        );
      });
      return match
        ? { kind: "order", identity, orderFound: true, nextPageUrl: null }
        : { kind: "refused", reason: "identity" };
    }

    const main = document.querySelector("main, [role='main']");
    if (
      !main ||
      ![...main.querySelectorAll("h1, h2")].some(
        (heading) =>
          show(heading) &&
          /^(?:purchase history|orders|purchases)$/iu.test(
            heading.textContent?.trim() ?? "",
          ),
      )
    )
      return { kind: "refused", reason: "unavailable" };
    const orderLinks = [
      ...main.querySelectorAll<HTMLAnchorElement>("a[href]"),
    ].filter((link) => {
      const url = URL.parse(link.href);
      return (
        show(link) &&
        url?.protocol === "https:" &&
        ((url.hostname === "vod.ebay.com" &&
          url.pathname === "/vod/FetchOrderDetails") ||
          (url.hostname === "www.ebay.com" &&
            url.pathname === "/mye/myebay/orderdetails")) &&
        /^\d{2}-\d{5}-\d{5}$/u.test(url.searchParams.get("orderId") ?? "")
      );
    });
    const orderFound = orderLinks.some(
      (link) =>
        new URL(link.href).searchParams.get("orderId") === target.orderNumber,
    );
    if (orderFound)
      return { kind: "order", identity, orderFound, nextPageUrl: null };

    const next = main.querySelector<HTMLAnchorElement>(
      "a[rel='next'], a.pagination__next",
    );
    const explicitEmpty = [...main.querySelectorAll("p, h2, h3")].some(
      (element) =>
        show(element) &&
        /^(?:no orders found|you have no orders)(?:\.|$)/iu.test(
          element.textContent?.trim() ?? "",
        ),
    );
    if (!orderLinks.length && !explicitEmpty)
      return { kind: "refused", reason: "unavailable" };
    return {
      kind: "order",
      identity,
      orderFound: false,
      nextPageUrl:
        next && show(next) && next.getAttribute("aria-disabled") !== "true"
          ? next.href
          : null,
    };
  }

  const selectors = {
    ups: {
      number: "#stApp_trackingNumber, [data-testid='tracking-number']",
      status: "#stApp_ShpmtProgress, [data-testid='tracking-status']",
    },
    usps: {
      number: ".tracking-number, [data-testid='tracking-number']",
      status:
        ".delivery_status .status, .status_feed .status, [data-testid='tracking-status']",
    },
    fedex: {
      number: "[data-testid='tracking-number'], .tracking-number, .tracking-id",
      status: "[data-testid='tracking-status'], .shipment-status, .status-text",
    },
  }[target.carrier];
  const numbers = new Set(
    [...document.querySelectorAll(selectors.number)]
      .filter(show)
      .map((element) =>
        (element.textContent ?? "")
          .replace(/^tracking (?:number|id)\s*:?\s*/iu, "")
          .replace(/[\s-]/gu, "")
          .toUpperCase(),
      ),
  );
  if (numbers.size !== 1 || !numbers.has(target.trackingNumber))
    return { kind: "refused", reason: "unavailable" };

  const labels: Record<string, BrowserTrackingStatus> = {
    "label created": "label_created",
    "shipping label created": "label_created",
    "pre-shipment": "label_created",
    "in transit": "in_transit",
    "on the way": "in_transit",
    "moving through network": "in_transit",
    "out for delivery": "out_for_delivery",
    delivered: "delivered",
    "delivery exception": "exception",
    exception: "exception",
    alert: "exception",
  };
  const statuses = new Set(
    [...document.querySelectorAll(selectors.status)]
      .filter(show)
      .flatMap((element) => {
        const status = labels[element.textContent?.trim().toLowerCase() ?? ""];
        return status ? [status] : [];
      }),
  );
  const [status] = statuses;
  return statuses.size === 1 && status
    ? { kind: "tracking", trackingNumber: target.trackingNumber, status }
    : { kind: "refused", reason: "unavailable" };
}
