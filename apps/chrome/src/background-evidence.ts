import type {
  BrowserEvidenceResult,
  BrowserReceiptPreview as Receipt,
  BrowserEvidenceTarget,
} from "@cubby/schemas/browser-repair";
import type { DebugSnapshot } from "./messages.ts";
import { BROWSER_TARGET } from "./capture-origins.ts";
import { isSharedCommercePage } from "./deny-list.ts";

// Claims and reports require a Chrome extension Origin. Safari's native
// bridge has no browser Origin and can still poll for regular Pi commands.
export const supportsBrowserEvidence = BROWSER_TARGET === "chrome";

type DomRead =
  | {
      kind: "access";
      badge: boolean;
      accountSignals?: DebugSnapshot["accountSignals"];
      accountProof?: DebugSnapshot["accountProof"];
    }
  | { kind: "profile"; identity: string; previousIdentity?: string }
  | {
      kind: "order";
      identity: string;
      orderFound: boolean;
      nextPageUrl: string | null;
      receipt?: Receipt;
    }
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
  target:
    | BrowserEvidenceTarget
    | { kind: "enroll_order"; accountIdentityDigest?: string }
    | { kind: "inspect_access" }
    | { kind: "inspect_order" },
  allowReceipt = false,
  allowDisclosure = false,
  identifierSource?: string,
  legacyPaging?: boolean,
  sharedHistory?: string | null,
  orderDomain?: string | null,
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
  let badge = false;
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
        ) {
          badge = true;
          continue;
        }
      }
      return el instanceof HTMLIFrameElement
        ? "Verification frame visible"
        : "Sign-in form visible";
    }
    // Checkpoints can be hosted on any approved origin. Account proof
    // and apparently complete history rows never override a challenge.
    if (
      document.querySelector(
        "form[action*='/checkpoint/' i], a[href*='/checkpoint/continue' i], form[action*='captcha' i], input[id*='captcha' i], img[id*='captcha' i], input[id*='otpcode' i]",
      )
    )
      return "Account checkpoint";
    return undefined;
  }
  function onEnrolledHistory() {
    if (!sharedHistory) return true;
    const index = new URL(sharedHistory);
    const path = index.pathname.replace(/\/$/u, "");
    const current = expected.pathname
      .replace(/\/$/u, "")
      .replace(/\/page\/[1-9]\d*$/u, "");
    if (index.origin !== expected.origin || current !== path) return false;
    // A language or region prefix alone can still be a platform-wide list.
    const store = /^\/([\w-]+)\/account\/orders$/u.exec(path)?.[1];
    const locale =
      /^[a-z]{2}(?:[-_][a-z]{4})?(?:[-_](?:[a-z]{2}|[0-9]{3}))?$/iu;
    return !!store && !locale.test(store);
  }
  function refusal(): DomRead | undefined {
    const issue = accessIssue();
    if (issue)
      return { kind: "refused", reason: "challenge", accessIssue: issue };
    if (!onEnrolledHistory()) return { kind: "refused", reason: "unavailable" };
    return undefined;
  }
  const refused = refusal();
  if (refused) return refused;

  if (target.kind === "inspect_access") return { kind: "access", badge };
  if (
    target.kind === "missing_order" ||
    target.kind === "enroll_order" ||
    target.kind === "inspect_order"
  ) {
    const hidden = '[hidden],[inert],[aria-hidden="true"],[contenteditable]';
    const printedTextVisible = (node: HTMLElement) => {
      const visible = (el: Element) =>
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (!visible(node)) return false;
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const parent = text.parentElement;
        if (
          parent &&
          parent !== node &&
          text.textContent?.trim() &&
          (parent.closest(hidden) || !visible(parent))
        )
          return false;
      }
      return true;
    };
    const amazon = expected.origin === "https://www.amazon.com";
    // Preserve the digest namespace of existing opt-ins. New markers
    // bind the full HTTPS origin and an explicit, self-identified profile.
    const previousNamespace = amazon
      ? "amazon"
      : expected.origin === "https://www.ebay.com"
        ? "ebay"
        : null;
    // A referenced heading takes precedence over aria-label. Accept one
    // visible label owned by this navigation, never an order or seller card.
    const accountMenu = (nav: Element) => {
      const reference = nav.getAttribute("aria-labelledby")?.trim();
      if (!reference) return nav.getAttribute("aria-label")?.trim();
      if (!/^[a-z0-9_:-]{1,100}$/iu.test(reference)) return;
      const labels = document.querySelectorAll<HTMLElement>(
        "#" + CSS.escape(reference),
      );
      const label = labels[0];
      if (
        labels.length !== 1 ||
        !(label instanceof HTMLElement) ||
        label.closest("nav,[role=navigation]") !== nav ||
        label.closest(
          "main,article,aside,footer,[role=main],[role=article],[contenteditable],[hidden],[inert],[aria-hidden=true]",
        ) ||
        !show(label) ||
        !printedTextVisible(label)
      )
        return;
      return label.innerText.trim();
    };
    // A same-origin account URL without credentials, query or fragment.
    const accountPath = (href: string) => {
      const url = URL.parse(href, document.baseURI);
      const path = url?.pathname.replace(/\/$/u, "");
      if (
        !url ||
        url.origin !== expected.origin ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !path ||
        path.length > 201 ||
        !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)+$/u.test(path) ||
        path === actual.pathname.replace(/\/$/u, "")
      )
        return;
      return path;
    };
    // A session-relative URL can identify different people. Require a separate
    // account identifier on the same Person or its navigation and bind both
    // to the printed self link. Undefined means no claim, null means conflict.
    const personPath = (link: HTMLAnchorElement, nav: Element) => {
      const item = link.closest("[itemscope]");
      const types = item?.getAttribute("itemtype")?.trim().split(/\s+/u);
      if (
        !item ||
        !types?.some((type) => /^https?:\/\/schema\.org\/Person$/u.test(type))
      )
        return;
      const id = item.getAttribute("itemid")?.trim();
      const path = accountPath(link.href);
      if (
        types.length !== 1 ||
        !nav.contains(item) ||
        item.hasAttribute("itemprop") ||
        item.parentElement?.closest("[itemscope]") ||
        (link !== item &&
          !/^(?:url)?$/u.test(link.getAttribute("itemprop")?.trim() ?? "")) ||
        !id ||
        !path ||
        accountPath(id) !== path ||
        item.hasAttribute("itemref")
      )
        return null;
      const identifiers = item.querySelectorAll('[itemprop~="identifier"]');
      const marker = identifiers[0];
      const declared = nav.getAttribute("data-account-id");
      if (
        identifiers.length > 1 ||
        (marker &&
          (!(marker instanceof HTMLElement) ||
            marker.closest("[itemscope]") !== item ||
            link.contains(marker) ||
            marker.closest("a[href]") ||
            marker.querySelector("a[href]") ||
            marker.closest(hidden) ||
            !show(marker) ||
            !printedTextVisible(marker)))
      )
        return null;
      const accountId =
        marker instanceof HTMLElement ? marker.innerText.trim() : declared;
      if (
        !accountId ||
        !/^[a-zA-Z0-9_-]{4,100}$/u.test(accountId) ||
        (declared !== null && declared !== accountId) ||
        !path.endsWith("/" + accountId)
      )
        return null;
      return path;
    };
    const accountMarkers = () => {
      const paths = new Set<string>();
      if (
        expected.protocol !== "https:" ||
        expected.username ||
        expected.password
      )
        return;
      // Visible same-origin self links that make no account claim. They
      // compete with a microdata claim, which has no label to rule them out.
      const unclaimed = new Set<string>();
      let declared = false;
      for (const link of document.querySelectorAll<HTMLAnchorElement>(
        'nav a[rel~="me"][href],[role=navigation] a[rel~="me"][href]',
      )) {
        const nav = link.closest("nav,[role=navigation]");
        if (
          !nav ||
          link.closest(
            "main,article,aside,footer,[role=main],[role=article],[contenteditable]",
          ) ||
          !show(link) ||
          !printedTextVisible(link) ||
          link.closest("[hidden],[inert],[aria-hidden=true]")
        )
          continue;
        const person = personPath(link, nav);
        if (person === null) return;
        const accountLabel = /^(?:my|your) account$/iu;
        const labelled = accountLabel.test(accountMenu(nav) ?? "");
        if (
          !labelled &&
          accountLabel.test(nav.getAttribute("aria-label")?.trim() ?? "")
        )
          return;
        if (person) {
          declared = true;
          paths.add(person);
          continue;
        }
        if (!labelled) {
          const url = URL.parse(link.href);
          if (url?.origin === expected.origin)
            unclaimed.add(accountPath(link.href) ?? "");
          continue;
        }
        const path = accountPath(link.href);
        const id = nav.getAttribute("data-account-id");
        if (
          !path ||
          !id ||
          !/^[a-zA-Z0-9_-]{4,100}$/u.test(id) ||
          !path.endsWith("/" + id)
        )
          return;
        paths.add(path);
      }
      if (declared && [...unclaimed].some((path) => !paths.has(path))) return;
      return paths;
    };
    // The signed-in account menu owns the stable profile link. Names and
    // customer links elsewhere in the document never establish identity.
    const previousAccountIds = () => {
      // On current Your Orders pages the signed-in navigation publishes
      // customerId in its own configuration instead of a public profile link.
      const profiles = new Set(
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
      if (!amazon || profiles.size) return profiles;
      const ids = new Set<string>();
      for (const script of document.querySelectorAll(
        "#a-page > script[type='text/javascript']",
      )) {
        const content = script.textContent ?? "";
        if (!content.includes("$Nav.declare('config.fixedBarBeacon'")) continue;
        for (const match of content.matchAll(
          /\bcustomerId\s*:\s*["'](A[A-Z0-9]{8,20})["']/gu,
        ))
          ids.add(match[1]!);
      }
      return ids;
    };
    // Both designs can be visible during a store rollout. Check them for
    // conflicts first. A saved grant must still prove its exact original
    // binding, including the full path for an origin-bound enrollment.
    const accountProofs = () => {
      const paths = accountMarkers();
      if (!paths || paths.size > 1) return;
      const [path] = paths;
      const proofs: string[] = [];
      if (previousNamespace) {
        const ids = previousAccountIds();
        if (ids.size > 1) return;
        const [id] = ids;
        if (id) {
          if (path && path.split("/").at(-1) !== id) return;
          proofs.push(previousNamespace + ":" + id);
        }
      }
      if (path) proofs.push(JSON.stringify([expected.origin, path]));
      return { proofs, originBound: !!path };
    };
    // Local inspection only. Presence helps distinguish absent markup from
    // conflicting evidence. These flags never establish account identity.
    const inspectSignals = () => {
      const present = (selector: string) =>
        Array.from(document.querySelectorAll(selector)).some(
          (el) =>
            el.closest("nav,[role=navigation],header,[role=banner]") &&
            !el.closest(
              hidden + ",main,article,aside,footer,[role=main],[role=article]",
            ) &&
            el.checkVisibility({
              opacityProperty: true,
              visibilityProperty: true,
            }),
        );
      return {
        selfLink: present('a[rel~="me"][href]'),
        accountId: present("[data-account-id]"),
        person: present(
          '[itemscope][itemtype~="https://schema.org/Person"],[itemscope][itemtype~="http://schema.org/Person"]',
        ),
        identifier: present('[itemprop~="identifier"]'),
      };
    };
    const markers = accountProofs();
    if (!markers?.proofs.length) {
      if (target.kind === "inspect_order")
        return {
          kind: "access",
          badge,
          accountSignals: inspectSignals(),
          accountProof: markers ? "missing" : "invalid_or_conflicting",
        };
      return { kind: "refused", reason: "identity" };
    }
    const { proofs } = markers;
    const digests = await Promise.all(
      proofs.map(async (proof) => {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(proof),
        );
        return [...new Uint8Array(digest)]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
      }),
    );
    if (location.href !== documentUrl)
      return { kind: "refused", reason: "redirect" };
    if (accessIssue()) return { kind: "refused", reason: "challenge" };
    const stable = JSON.stringify(accountProofs()) === JSON.stringify(markers);
    // Local inspection returns only the proof source, never a digest or path.
    if (target.kind === "inspect_order") {
      return {
        kind: "access",
        badge,
        ...(!markers.originBound && { accountSignals: inspectSignals() }),
        accountProof: !stable
          ? "changed"
          : proofs.length === 2
            ? "both"
            : markers.originBound
              ? "origin"
              : "legacy",
      };
    }
    // Prefer the origin-bound proof for new enrollments. The old digest
    // is only for checking duplicates locally, never for a second grant.
    const identity =
      target.kind === "enroll_order" &&
      target.accountIdentityDigest === undefined
        ? digests.at(-1)
        : target.accountIdentityDigest;
    if (!identity || !digests.includes(identity) || !stable)
      return { kind: "refused", reason: "identity" };

    if (target.kind === "enroll_order")
      return {
        kind: "profile",
        identity,
        ...(!target.accountIdentityDigest && digests.length === 2
          ? { previousIdentity: digests[0] }
          : {}),
      };
    const orderNumber = target.orderNumber;
    const readReceipt = (history: Element): Receipt | undefined => {
      const record = (value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined;
      const schemaContext = (value: unknown) =>
        value === "https://schema.org" || value === "https://schema.org/";
      const isType = (value: unknown, type: string) =>
        value === type || value === `https://schema.org/${type}`;
      const minor = (value: unknown, allowZero = false) => {
        if (typeof value !== "string" && typeof value !== "number") return;
        const match = /^(\d{1,6})(?:\.(\d{1,2}))?$/u.exec(String(value));
        if (!match) return;
        const cents =
          Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
        return cents >= (allowZero ? 0 : 1) && cents <= 99_999_999
          ? cents
          : undefined;
      };
      const kinds = ["tax", "shipping", "fee", "tip", "discount"] as const;
      const hasAdjustment = (
        value: Record<string, unknown>,
        allowCharges = false,
      ) =>
        Object.keys(value).some(
          (key) =>
            !(allowCharges && kinds.some((kind) => kind === key)) &&
            /discount|coupon|refund|return|cancel|credit|adjust|replac|substitut|chargeback|tax|gift|shipping|surcharge|fee|^tip|gratuity|rebate|deliveryCharge|priceComponent/iu.test(
              key,
            ),
        );

      const orders: Record<string, unknown>[] = [];
      let budget = 100_000;
      // A competing Order anywhere in the bounded document vetoes a
      // receipt. Only the original document, graph and main entity can
      // supply one. Walk iteratively so depth never hides a conflict.
      const collect = (root: unknown) => {
        const pending = [{ node: root, context: false, eligible: true }];
        while (pending.length) {
          const { node, context, eligible } = pending.pop()!;
          if (Array.isArray(node)) {
            for (const item of node)
              pending.push({ node: item, context, eligible });
            continue;
          }
          const value = record(node);
          if (!value) continue;
          const trustedContext = Object.hasOwn(value, "@context")
            ? schemaContext(value["@context"])
            : context;
          const types: unknown[] = Array.isArray(value["@type"])
            ? value["@type"]
            : [value["@type"]];
          if (
            types.some((type) => isType(type, "Order")) &&
            value.orderNumber === orderNumber
          )
            orders.push(
              eligible && trustedContext && types.length === 1 ? value : {},
            );
          for (const [key, child] of Object.entries(value)) {
            if (child && typeof child === "object")
              pending.push({
                node: child,
                context: trustedContext,
                eligible:
                  eligible && (key === "@graph" || key === "mainEntity"),
              });
          }
        }
      };
      for (const script of document.querySelectorAll(
        'script[type="application/ld+json"]',
      )) {
        if (!document.head.contains(script) && !history.contains(script))
          continue;
        const source = script.textContent ?? "";
        budget -= source.length;
        if (budget < 0) return;
        try {
          collect(JSON.parse(source));
        } catch {
          return;
        }
      }
      const [order] = orders;
      if (
        orders.length !== 1 ||
        !order ||
        !isType(order.orderStatus, "OrderDelivered") ||
        hasAdjustment(order, true) ||
        order.acceptedOffer !== undefined ||
        order.partOfInvoice !== undefined
      )
        return;
      const due = record(order.totalPaymentDue);
      if (
        Object.hasOwn(order, "totalPaymentDue") &&
        (!due ||
          !isType(due["@type"], "PriceSpecification") ||
          due["@context"] !== undefined ||
          hasAdjustment(due))
      )
        return;
      const totalMinor = due ? minor(due.price) : minor(order.price);
      if (
        !totalMinor ||
        (due ?? order).priceCurrency !== "USD" ||
        (Object.hasOwn(order, "price") && minor(order.price) !== totalMinor) ||
        (Object.hasOwn(order, "priceCurrency") && order.priceCurrency !== "USD")
      )
        return;

      // Interpret only explicit order-level magnitudes. A currency-less
      // scalar inherits the order currency. Nested prices must state it.
      const chargesMinor: NonNullable<Receipt["chargesMinor"]> = {};
      for (const kind of kinds) {
        if (!Object.hasOwn(order, kind)) continue;
        const raw = order[kind];
        const specification = record(raw);
        if (
          specification &&
          (!isType(specification["@type"], "PriceSpecification") ||
            specification.priceCurrency !== "USD" ||
            Object.keys(specification).some(
              (key) => !["@type", "price", "priceCurrency"].includes(key),
            ))
        )
          return;
        const value = minor(specification ? specification.price : raw, true);
        if (value === undefined) return;
        if (value) chargesMinor[kind] = value;
      }

      const items: unknown[] = Array.isArray(order.orderedItem)
        ? order.orderedItem
        : [order.orderedItem];
      if (!items.length || items.length > 20) return;
      const lines: Receipt["lines"] = [];
      const titles = new Set<string>();
      const parseLine = (item: unknown) => {
        const line = record(item);
        const product = record(line?.orderedItem);
        const price = record(line?.priceSpecification);
        if (
          !line ||
          !isType(line["@type"], "OrderItem") ||
          line["@context"] !== undefined ||
          hasAdjustment(line) ||
          (line.orderItemStatus !== undefined &&
            !isType(line.orderItemStatus, "OrderDelivered")) ||
          !product ||
          !isType(product["@type"], "Product") ||
          product["@context"] !== undefined ||
          !price ||
          !isType(price["@type"], "UnitPriceSpecification") ||
          price["@context"] !== undefined ||
          hasAdjustment(price) ||
          price.priceCurrency !== "USD" ||
          Object.hasOwn(price, "referenceQuantity") ||
          Object.hasOwn(price, "minPrice") ||
          Object.hasOwn(price, "maxPrice")
        )
          return;
        const quantity = line.orderQuantity;
        const unitMinor = minor(price.price);
        const title = product.name;
        if (
          typeof quantity !== "number" ||
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          quantity > 999 ||
          !unitMinor ||
          typeof title !== "string" ||
          !title.trim() ||
          title.length > 160 ||
          /[<>@\p{C}]|:\/\/|\bwww\.|(?:\d[ .()+-]*){7}|\b(?:ship(?:ping)? to|billing address|account number|p\.?\s*o\.?\s*box|post office box|custom(?:ized)? (?:label|print|name)|personalized)\b/iu.test(
            title,
          ) ||
          /\b\d+\s+(?:[\p{L}\d.]+\s+){1,4}(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct)\b/iu.test(
            title,
          )
        )
          return;
        const cleanTitle = title.trim();
        return { title: cleanTitle, quantity, unitMinor };
      };
      for (const item of items) {
        const parsed = parseLine(item);
        if (!parsed) return;
        const key = parsed.title.normalize("NFKC").toLowerCase();
        if (titles.has(key)) return;
        titles.add(key);
        lines.push(parsed);
      }
      const itemTotal = lines.reduce(
        (sum, line) => sum + line.quantity * line.unitMinor,
        0,
      );
      const chargeTotal = kinds.reduce(
        (sum, kind) =>
          sum + (kind === "discount" ? -1 : 1) * (chargesMinor[kind] ?? 0),
        0,
      );
      if (itemTotal + chargeTotal !== totalMinor) return;
      return {
        orderNumber,
        currency: "USD",
        totalMinor,
        lines,
        ...(Object.keys(chargesMinor).length ? { chargesMinor } : {}),
      };
    };
    const foundOrder = (history: Element, exactLink: boolean): DomRead => {
      const receipt =
        allowReceipt && exactLink ? readReceipt(history) : undefined;
      return {
        kind: "order",
        identity,
        orderFound: true,
        nextPageUrl: null,
        ...(receipt ? { receipt } : {}),
      };
    };
    const detailLabel =
      /^(?:(?:view|see|show|open)\s+)?(?:(?:order|purchase)\s+)?(?:details?|summary|receipt|invoice)(?:\s+again)?$/iu;
    const printedNumber = (text: string) =>
      /[#0-9]/u.test(text)
        ? /^(?:(order|purchase)\s+(?:(?:number|id)\s*:?\s+)?#?|#)([a-z0-9][a-z0-9_.-]{0,63})$/iu.exec(
            text,
          )
        : null;
    const cardSelector =
      '[itemscope][itemtype="https://schema.org/Order"],article,li,tr,[role="row"],[role="article"],[role="listitem"]';
    const mentionsTarget = (value: string) =>
      value
        .split(/[^a-z0-9_.-]+/iu)
        .some((token) => token === orderNumber || token === orderNumber + ".");
    // Scope the read to one visible history landmark. A matching link
    // elsewhere on the account page cannot corroborate this history.
    const historyRegion = () => {
      const regions = new Set<Element>();
      for (const heading of document.querySelectorAll(
        'h1,h2,h3,[role="heading"]',
      )) {
        if (
          !(heading instanceof HTMLElement) ||
          !show(heading) ||
          heading.closest(hidden) ||
          heading.closest(
            'aside,footer,nav,form,dialog,[role="dialog"],[role="navigation"],[role="complementary"]',
          ) ||
          !/^(?:(?:my|your) )?(?:purchase history|order history|orders|purchases)$/iu.test(
            heading.innerText.trim(),
          ) ||
          !printedTextVisible(heading)
        )
          continue;
        const region =
          heading.closest('main,[role="main"],section,[role="region"]') ??
          heading.closest("div");
        if (region) regions.add(region);
      }
      // A member-enrolled index can also identify itself structurally.
      // Never infer a miss or a next page from an unlabelled list.
      const structuredOnly = regions.size === 0;
      const listSelector =
        '[itemscope][itemtype="https://schema.org/ItemList"]';
      if (structuredOnly && target.history) {
        for (const list of document.querySelectorAll("main,[role=main]")) {
          if (list.matches(listSelector) && show(list) && !list.closest(hidden))
            regions.add(list);
        }
      }
      // Nested labels can describe the same list. Only a positive printed
      // match inside every landmark is usable in that case, never a miss.
      let main: Element | undefined;
      for (const region of regions) {
        if (!main || main.contains(region)) main = region;
        else if (!region.contains(main)) return;
      }
      return (
        main && { main, nested: regions.size > 1, structuredOnly, listSelector }
      );
    };
    const region = historyRegion();
    if (!region) return { kind: "refused", reason: "unavailable" };
    const { main, nested, structuredOnly, listSelector } = region;
    // A pager or loading indicator may be a sibling of the history list.
    // Only the list itself can supply order links or receipt evidence.
    const container = main.closest('main,[role="main"]') ?? main;
    const activeMarker = (node: Element) => !node.closest(hidden) && show(node);
    if (
      container.closest('[aria-busy="true"]') ||
      [...container.querySelectorAll('[aria-busy="true"]')].some(activeMarker)
    )
      return { kind: "refused", reason: "unavailable" };

    const excludedLink =
      'form,[download],[aria-disabled="true"],[role="button"]';
    // A printed row heading can corroborate a local path. Never pair a
    // heading with links in a sibling or nested card.
    const indexHistory = (history: Element) => {
      const headings = new Map<Element, RegExpExecArray | null>();
      let unresolvedTarget = false;
      for (const heading of history.querySelectorAll<HTMLElement>(
        'h1,h2,h3,h4,h5,h6,[role="heading"],th[scope="row"],[role="rowheader"]',
      )) {
        if (
          !(heading instanceof HTMLElement) ||
          !show(heading) ||
          heading.closest(hidden)
        )
          continue;
        const text = heading.innerText.trim();
        if (mentionsTarget(text)) unresolvedTarget = true;
        const printed = printedNumber(text);
        if (!printed?.[1] || !printedTextVisible(heading)) continue;
        const card = heading.closest(cardSelector);
        if (!card || !history.contains(card)) continue;
        headings.set(card, headings.has(card) ? null : printed);
      }
      const links: HTMLAnchorElement[] = [];
      // Index each card once. Several copies of the same link agree, while
      // competing detail destinations make the heading ambiguous.
      const destinations = new Map<Element, string>();
      for (const link of history.querySelectorAll("a[href]")) {
        if (
          !(link instanceof HTMLAnchorElement) ||
          !show(link) ||
          link.closest(hidden)
        )
          continue;
        if (link.closest(excludedLink) || !printedTextVisible(link)) continue;
        const visible = link.innerText.trim();
        const label = link.getAttribute("aria-label")?.trim() ?? "";
        // Excluded and action links are neither order proof nor a reason to
        // stop before the next verified history page.
        if (
          /\b(?:buy|pay|cart|cancel|return|refund|submit|send|message|edit|delete|checkout)\b/iu.test(
            [visible, label, link.title].join(" "),
          )
        )
          continue;
        if (
          mentionsTarget(link.href) ||
          mentionsTarget(visible) ||
          mentionsTarget(label)
        )
          unresolvedTarget = true;
        links.push(link);
        const card = link.closest(cardSelector);
        if (!card || !headings.has(card)) continue;
        if (
          !detailLabel.test(visible) &&
          !detailLabel.test(label) &&
          !detailLabel.test(link.title.trim()) &&
          !printedNumber(visible)
        )
          continue;
        const previous = destinations.get(card);
        if (previous && previous !== link.href) headings.set(card, null);
        destinations.set(card, link.href);
      }
      return { headings, links, unresolvedTarget };
    };
    const nextLabel =
      /^(?:(?:go to )?next(?: page)?|older (?:orders|purchases)|(?:load|show|view) more(?: orders| purchases)?|[›»→❯>])(?:\s*(?:->|[›»→❯>▸➜]))?$/iu;
    const pageNumber = (text: string) => {
      const number = /^(?:(?:go to )?page )?([1-9]\d*)$/iu.exec(text);
      return number ? Number(number[1]) : undefined;
    };
    // A numbered pager can have no Next label. Never jump a gap or
    // navigate a button. The runner still verifies the exact destination.
    const pagers = new Map<Element, boolean>();
    for (const nav of container.querySelectorAll('nav,[role="navigation"]')) {
      if (nav.closest(hidden)) continue;
      const current = [...nav.querySelectorAll('[aria-current="page"]')].filter(
        activeMarker,
      );
      if (
        current.length ||
        /\b(?:pages|pagination)\b/iu.test(nav.getAttribute("aria-label") ?? "")
      ) {
        const active = pageNumber(current[0]?.textContent?.trim() ?? "");
        if (
          current.length > 1 ||
          (active !== undefined && active !== target.page)
        )
          return { kind: "refused", reason: "unavailable" };
        pagers.set(nav, active === target.page);
      }
    }
    const { headings, links, unresolvedTarget } = indexHistory(main);
    // Local proof only. Never visit a link or transmit its parameters.
    // Match a single explicit order key. An action, duplicate alias or
    // redirect parameter cannot establish the order even on a known route.
    // A shared host can serve several shops. Bind detail evidence to the
    // enrolled index, including when the current document is a later page.
    const inHistory = (url: URL) => {
      if (!sharedHistory) return true;
      const index = new URL(sharedHistory);
      const path = index.pathname.replace(/\/$/u, "");
      const detail = url.pathname.replace(/\/$/u, "");
      return (
        index.origin === expected.origin &&
        url.origin === index.origin &&
        path !== "" &&
        (detail === path || detail.slice(0, detail.lastIndexOf("/")) === path)
      );
    };
    const detailDestination = (url: URL) =>
      inHistory(url) &&
      !/(?:return|reorder|cancel|delete|refund|remove|checkout|redirect|paynow|buy|cart|login|signout)/iu.test(
        url.pathname,
      );
    // A detail host can differ from the list host. Require an independent
    // printed label/value pair in the same region. This proves presence
    // only. Never open this link or project a receipt from it.
    const pairedReference = (link: HTMLAnchorElement) => {
      if (!link.search || sharedHistory || !orderDomain) return false;
      const url = URL.parse(link.href);
      if (
        !url ||
        expected.hostname.replace(/^www\./u, "") !== orderDomain ||
        url.origin === expected.origin ||
        url.protocol !== "https:" ||
        !url.hostname.endsWith("." + orderDomain) ||
        url.username ||
        url.password ||
        url.hash ||
        url.port ||
        !detailDestination(url) ||
        !/^\/[a-z0-9/_-]+$/iu.test(url.pathname) ||
        !detailLabel.test(link.innerText.trim()) ||
        link.closest("[onclick]") ||
        url.searchParams.get("orderId") !== orderNumber ||
        url.searchParams.size !==
          (url.searchParams.has("purchaseOrderId") ? 2 : 1) ||
        !/^[a-z0-9_.-]{1,100}$/iu.test(
          url.searchParams.get("purchaseOrderId") ?? orderNumber,
        )
      )
        return false;
      const region = link.closest('section,[role="region"]');
      if (
        !region ||
        !main.contains(region) ||
        region.querySelectorAll("a[href]").length !== 1
      )
        return false;
      const labels = [
        ...region.querySelectorAll<HTMLElement>(":scope *:not(:has(*))"),
      ].filter((el) =>
        /^(?:order|purchase) (?:number|id):?$/iu.test(
          el.textContent?.trim() ?? "",
        ),
      );
      const [label] = labels;
      const value = label?.nextElementSibling;
      return (
        labels.length === 1 &&
        label &&
        value instanceof HTMLElement &&
        label.parentElement?.childElementCount === 2 &&
        value.innerText.trim() === orderNumber &&
        [label, value].every(
          (el) => show(el) && !el.closest(hidden) && printedTextVisible(el),
        )
      );
    };
    const detailReference = (link: HTMLAnchorElement) => {
      const url = URL.parse(link.href);
      if (!url || url.username || url.password || url.hash || url.port) return;
      // Previously enrolled histories can display a detail reference on
      // a separate origin. This exception conveys no navigation authority.
      const legacyReference =
        expected.origin === "https://www.ebay.com" &&
        url.origin === "https://vod.ebay.com" &&
        url.pathname === "/vod/FetchOrderDetails";
      if (!legacyReference && url.origin !== expected.origin) return;
      const visible = link.innerText.trim();
      const label = (link.getAttribute("aria-label") || visible).trim();
      if (!detailDestination(url)) return;
      const card = link.closest(cardSelector);
      const heading = card ? headings.get(card) : undefined;
      if (heading === null) return;
      // The visible identifier and the card must agree with the URL.
      // An accessible action label cannot override a different printed ID.
      const printed = printedNumber(visible);
      if (visible !== label && !detailLabel.test(label)) return;
      if (printed && heading && printed[2] !== heading[2]) return;
      const proof =
        printed ?? (detailLabel.test(visible) ? heading : undefined);
      // A path key needs independent, visible confirmation. A bare detail
      // label counts only within the same uniquely labelled order card.
      // inHistory checked the storefront, so drop its prefix before matching.
      const detailPath =
        sharedHistory && !url.search
          ? url.pathname.slice(url.pathname.indexOf("/", 1))
          : url.pathname;
      const pathKey =
        /^\/(?:account\/)?(orders|purchases)\/([a-z0-9][a-z0-9_.-]{0,63})\/?$/iu.exec(
          detailPath,
        );
      if (pathKey && /[0-9]/u.test(pathKey[2] ?? "")) {
        if (
          url.search ||
          url.origin !== expected.origin ||
          !proof ||
          proof[2] !== pathKey[2]
        )
          return;
        for (const kind of [proof[1], heading?.[1]])
          if (kind && kind.toLowerCase() + "s" !== pathKey[1]?.toLowerCase())
            return;
        return proof[2];
      }
      if (
        (!detailLabel.test(label) && (!printed || legacyReference)) ||
        !/^\/[a-z0-9/_-]+$/iu.test(url.pathname)
      )
        return;
      let reference: string | undefined;
      for (const [key, value] of url.searchParams) {
        if (key === "ref" && /^[a-z0-9_-]{1,64}$/iu.test(value)) continue;
        if (
          reference !== undefined ||
          !/^order_?(?:id|number)$/iu.test(key) ||
          !/^[a-z0-9_.-]{1,100}$/iu.test(value)
        )
          return;
        reference = value;
      }
      const number = (printed ?? heading)?.[2];
      return number && number !== reference ? undefined : reference;
    };
    // Require two independent representations in the same Order. The
    // reference is never followed, uploaded or used to grant navigation.
    const structuredOrder = (main: Element): DomRead | undefined => {
      if (!main.matches(listSelector)) return;
      const fields = [
        ...main.querySelectorAll<HTMLElement>('[itemprop~="orderNumber"]'),
      ].filter((field) => field.textContent?.trim() === orderNumber);
      if (fields.length) {
        const field = fields[0]!;
        const row = field.closest("[itemscope]");
        const link = field.closest("a");
        const address = link && URL.parse(link.href);
        const heading = row ? headings.get(row) : undefined;
        if (
          fields.length !== 1 ||
          !(field instanceof HTMLElement) ||
          !row?.matches(
            '[itemprop~="itemListElement"][itemtype="https://schema.org/Order"]',
          ) ||
          row.parentElement?.closest("[itemscope]") !== main ||
          heading === null ||
          (heading && heading[2] !== orderNumber) ||
          row.querySelectorAll("a[href]").length !== 1 ||
          row.querySelectorAll('[itemprop~="orderNumber"]').length !== 1 ||
          row.querySelectorAll('[itemprop~="url"]').length !== 1 ||
          field.closest(
            'aside,nav,footer,dialog,[role="dialog"],[role="complementary"],[itemref]',
          ) ||
          !activeMarker(field) ||
          field.innerText.trim() !== orderNumber ||
          !link ||
          !links.includes(link) ||
          !row.contains(link) ||
          !link.matches('[itemprop~="url"]') ||
          !address ||
          address.origin !== expected.origin ||
          address.username ||
          address.password ||
          address.hash ||
          address.search ||
          address.pathname.includes("%") ||
          address.pathname.split("/").at(-1) !== orderNumber ||
          !detailDestination(address)
        )
          return { kind: "refused", reason: "unavailable" };
        return foundOrder(main, true);
      }
    };
    const readLabeledOrder = (): DomRead | undefined => {
      if (!structuredOnly && orderDomain) {
        const paired = links.filter(pairedReference);
        if (paired.length > 1)
          return { kind: "refused", reason: "unavailable" };
        if (paired.length) return foundOrder(main, false);
      }
      if (nested) return { kind: "refused", reason: "unavailable" };
      const proof = target.history && structuredOrder(main);
      if (proof) return proof;
      if (structuredOnly) return { kind: "refused", reason: "unavailable" };
    };
    const hit = readLabeledOrder();
    if (hit) return hit;
    const orderLinks = links.flatMap((link) => {
      const reference = detailReference(link);
      return reference ? [{ reference, href: link.href }] : [];
    });
    const matches = orderLinks.filter((link) => link.reference === orderNumber);
    const [match] = matches;
    if (match)
      return foundOrder(
        main,
        matches.every((link) => link.href === match.href),
      );
    // A filtered list can prove a hit or lead to the next page, but it
    // cannot establish a terminal miss. Do not retain search terms.
    const partialHistory = () => {
      const restricted = (value: string | null) =>
        /^(?:(?:\d[\d,]* )?orders? (?:placed )?(?:in (?:the )?)?)?(?:(?:past|last|previous|this) (?:\d+ )?(?:days?|weeks?|months?|years?)|(?:19|20)\d\d|(?:open|pending|shipped|delivered|cancelled|canceled|archived|returned)(?: orders?)?)$/iu.test(
          value
            ?.trim()
            .replace(/\s+/gu, " ")
            .replace(/^showing /iu, "")
            .replace(/(?:\s*\([\d,]+\))?\s*[.▾▼]?$/u, "") ?? "",
        );
      for (const marker of container.querySelectorAll(
        'select,input[type="search"],[role="searchbox"],[aria-pressed="true"],[aria-selected="true"],[role="status"],[role="combobox"],[aria-haspopup],[role="button"],p,button,label,span:not(:has(*)),div:not(:has(*))',
      )) {
        if (
          !(marker instanceof HTMLElement) ||
          !activeMarker(marker) ||
          marker.closest('[aria-selected="false"],[aria-pressed="false"]')
        )
          continue;
        if (marker instanceof HTMLInputElement) {
          if (marker.value.trim()) return true;
          continue;
        }
        if (marker instanceof HTMLSelectElement) {
          if (
            [...marker.selectedOptions].some((option) =>
              restricted(option.label),
            )
          )
            return true;
          continue;
        }
        const label = marker.innerText.trim();
        if (marker.matches('[role="searchbox"]') && label) return true;
        if (
          marker.matches(
            '[aria-pressed="true"],[aria-selected="true"],[role="combobox"],[aria-haspopup],[role="button"]',
          ) &&
          [
            label,
            marker.getAttribute("aria-label"),
            marker.getAttribute("aria-valuetext"),
          ].some(restricted)
        )
          return true;
        if (
          restricted(label) &&
          /\b(?:orders?|past|last|previous|this)\b/iu.test(label)
        )
          return true;
        const range =
          /^(?:showing )?(?:orders? )?(\d+)\s*[-–—]\s*(\d+) of (\d+)(?: orders?)?$/iu.exec(
            label.replace(/(?<=\d),(?=\d{3}\b)/gu, ""),
          );
        if (
          range &&
          (Number(range[2]) !== Number(range[3]) ||
            (target.page === 1 && Number(range[1]) > 1))
        )
          return true;
      }
      return false;
    };

    const readOrderMiss = (): DomRead => {
      // A printed number can rule out a miss even when its row has no
      // verifiable detail link. It cannot establish a hit or a receipt.
      if (
        unresolvedTarget ||
        !(main instanceof HTMLElement) ||
        mentionsTarget(main.innerText) ||
        (!target.history && !legacyPaging)
      )
        return { kind: "refused", reason: "unavailable" };
      // A live cursor or an unfinished render cannot establish the end of
      // history. Only pass a link to the runner, which checks the exact route.
      let laterPage = false;
      let nextPageUrl: string | null = null;
      for (const control of container.querySelectorAll(
        'a,button,[role="button"],[role="link"],input[type="button"],input[type="submit"]',
      )) {
        if (
          !activeMarker(control) ||
          control.closest('[aria-disabled="true"],:disabled')
        )
          continue;
        const visible = (
          control instanceof HTMLInputElement
            ? control.value
            : control instanceof HTMLElement
              ? control.innerText
              : (control.textContent ?? "")
        ).trim();
        const label = control.getAttribute("aria-label")?.trim() ?? "";
        const title = control.getAttribute("title")?.trim() ?? "";
        const link = control instanceof HTMLAnchorElement ? control : null;
        const pager = control.closest('nav,[role="navigation"]');
        let numberedNext = false;
        if (pager && pagers.has(pager)) {
          const numbers = new Set(
            [visible, label, title]
              .map(pageNumber)
              .filter((n) => n !== undefined),
          );
          if (numbers.size > 1)
            return { kind: "refused", reason: "unavailable" };
          const [number] = numbers;
          if (number !== undefined && number > target.page) {
            laterPage = true;
            numberedNext =
              pagers.get(pager) === true && number === target.page + 1;
          }
        }
        if (
          !numberedNext &&
          !nextLabel.test(title) &&
          !link?.relList.contains("next") &&
          !nextLabel.test(visible) &&
          !nextLabel.test(label)
        )
          continue;
        if (
          !link?.hasAttribute("href") ||
          link.closest('form,[download],[role="button"],[contenteditable]') ||
          (nextPageUrl && nextPageUrl !== link.href) ||
          /\b(?:buy|cart|pay|cancel|return|refund|submit|send|message|edit|change|delete|checkout)\b/iu.test(
            label + " " + visible + " " + title,
          )
        )
          return { kind: "refused", reason: "unavailable" };
        nextPageUrl = link.href;
      }
      if (!nextPageUrl && (laterPage || partialHistory()))
        return { kind: "refused", reason: "unavailable" };
      const explicitEmpty = [...main.querySelectorAll("p, h2, h3")].some(
        (element) =>
          element instanceof HTMLElement &&
          activeMarker(element) &&
          printedTextVisible(element) &&
          /^(?:no orders found|you have no orders)\.?$/iu.test(
            element.textContent?.trim() ?? "",
          ),
      );
      if (!orderLinks.length && !explicitEmpty)
        return { kind: "refused", reason: "unavailable" };
      return {
        kind: "order",
        identity,
        orderFound: false,
        nextPageUrl,
      };
    };
    return readOrderMiss();
  }

  const readParcel = (): DomRead => {
    // Find the visible parcel, independent of the carrier's classes and route.
    // Send one bounded result block, never the document, form values or links.
    const id = target.trackingNumber;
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

/** Diagnostic for the page already authorized for inspection. Never report
 * frame URLs, account digests or form contents. */
export async function inspectEvidenceAccess(
  tabId: number,
  url: string,
  mode: DebugSnapshot["reviewKind"],
) {
  const store = mode === "order" || mode === "order_list";
  const sharedHistory =
    mode === "order_list" && isSharedCommercePage(url) ? url : null;
  const args: Parameters<typeof readEvidenceDocument> = [
    url,
    store ? { kind: "inspect_order" } : { kind: "inspect_access" },
    false,
    false,
    "",
    false,
    sharedHistory,
  ];
  const [read] = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: readEvidenceDocument,
      args,
    })
    .catch(() => []);
  const result = read?.result;
  if (result?.kind === "access" && result.accountProof) {
    const proof = result.accountProof;
    const recognized =
      proof === "origin" || proof === "both" || proof === "legacy";
    return {
      orderAccount: recognized
        ? ("recognized" as const)
        : ("identity" as const),
      accountProof: proof,
      ...(result.accountSignals && { accountSignals: result.accountSignals }),
    };
  }
  if (result?.kind === "access")
    return {
      evidenceAccess: result.badge
        ? "Passive verification badge"
        : "No verification prompt detected",
    };
  const issue = result?.kind === "refused" ? result.accessIssue : undefined;
  const orderAccount =
    result?.kind === "refused" ? result.reason : ("unavailable" as const);
  return {
    ...(store ? { orderAccount } : {}),
    ...(issue ? { evidenceAccess: issue } : {}),
  };
}
