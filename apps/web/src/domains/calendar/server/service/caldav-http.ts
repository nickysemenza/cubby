import { userId, type UserId } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { DOMParser, type Document, type Element } from "@xmldom/xmldom";

import { concatBytes } from "~/server/external-fetch";
import { createLogger } from "~/server/observability/log";
import { withTrace } from "~/server/observability/tracing";

import {
  CALDAV_BASE,
  CALDAV_METHODS,
  CALDAV_ALLOW,
  calDavTarget,
  calDavProtocolResponse,
  type CalDavTarget,
} from "../repo/caldav-protocol";
import {
  CALDAV_COLLECTION_NAMES,
  CALDAV_COLLECTION_SPEC,
  CalDavError,
  type CalDavBackend,
  type CalDavCollection,
  type CalDavComponent,
  type CalDavResource,
} from "../repo/caldav-types";
import { etagMatches } from "../repo/contracts";
import type { CalDavResourceMetadata } from "../repo/sql-store";
import { parseCalDavInput, todoCompletedAt } from "./caldav-ics";

export type CalDavHttpBackend = CalDavBackend & {
  listMetadata?(
    collection: CalDavCollection,
    actorId: UserId,
  ): CalDavResourceMetadata[];
  getMetadata?(
    collection: CalDavCollection,
    filename: string,
    actorId: UserId,
  ): CalDavResourceMetadata | null;
};

const log = createLogger("caldav");

const DAV = "DAV:";
const CALDAV = "urn:ietf:params:xml:ns:caldav";
const CS = "http://calendarserver.org/ns/";
const APPLE_ICAL = "http://apple.com/ns/ical/";
const XML_HEADERS = {
  "Content-Type": "application/xml; charset=utf-8",
  "Cache-Control": "no-store",
};
const MULTISTATUS_OPEN = `<D:multistatus xmlns:D="${DAV}" xmlns:C="${CALDAV}" xmlns:CS="${CS}" xmlns:A="${APPLE_ICAL}">`;
const KNOWN_PREFIXES: Record<string, string> = {
  [DAV]: "D",
  [CALDAV]: "C",
  [CS]: "CS",
  [APPLE_ICAL]: "A",
};
const textEncoder = new TextEncoder();

type Property = { namespace: string; name: string };
type Selection = { mode: "all" | "names" | "selected"; properties: Property[] };
interface XmlProp {
  namespace: string;
  name: string;
  xml: string;
  emptyXml: string;
}
const ALL: Selection = { mode: "all", properties: [] };

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;");
}
function escapeXmlAttr(value: string): string {
  return escapeXml(value).replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function emptyPropXml(namespace: string, name: string): string {
  const prefix = KNOWN_PREFIXES[namespace];
  if (prefix) return `<${prefix}:${name}/>`;
  return namespace
    ? `<${name} xmlns="${escapeXmlAttr(namespace)}"/>`
    : `<${name} xmlns=""/>`;
}
function xmlProp(namespace: string, name: string, innerXml?: string): XmlProp {
  const prefix = KNOWN_PREFIXES[namespace];
  const tag = prefix ? `${prefix}:${name}` : name;
  const emptyXml = emptyPropXml(namespace, name);
  return {
    namespace,
    name,
    emptyXml,
    xml: innerXml !== undefined ? `<${tag}>${innerXml}</${tag}>` : emptyXml,
  };
}
function textProp(namespace: string, name: string, text: string): XmlProp {
  return xmlProp(namespace, name, escapeXml(text));
}
function documentRoot(document: Document): Element {
  if (!document.documentElement) throw new CalDavError(400, "Missing XML root");
  return document.documentElement;
}
function children(node: Element): Element[] {
  return Array.from(node.childNodes).filter(
    (child): child is Element => child.nodeType === 1,
  );
}
function is(node: Element, namespace: string, name: string): boolean {
  return node.namespaceURI === namespace && node.localName === name;
}
function xmlResponse(body: string, status = 207): Response {
  return new Response(body, {
    status,
    headers: XML_HEADERS,
  });
}
function davError(status: number, tag: string, description: string): Response {
  const isCalDavCondition = [
    "supported-filter",
    "supported-collation",
    "valid-filter",
    "valid-calendar-data",
    "no-uid-conflict",
  ].includes(tag);
  const condition = isCalDavCondition
    ? `<E:${tag} xmlns:E="${CALDAV}"/>`
    : `<D:${tag}/>`;
  return xmlResponse(
    `<D:error xmlns:D="${DAV}">${condition}<D:responsedescription>${escapeXml(description)}</D:responsedescription></D:error>`,
    status,
  );
}
function multistatus(entries: readonly string[]): Response {
  return xmlResponse(`${MULTISTATUS_OPEN}${entries.join("")}</D:multistatus>`);
}
function hrefFor(collection?: CalDavCollection, filename?: string): string {
  return collection
    ? `${CALDAV_BASE}/calendars/me/${collection}/${filename ? encodeURIComponent(filename) : ""}`
    : `${CALDAV_BASE}/`;
}
function statusResponse(href: string): string {
  return `<D:response><D:href>${escapeXml(href)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`;
}
function propResponse(
  href: string,
  props: readonly XmlProp[],
  selection: Selection,
): string {
  const known: string[] = [];
  const unknown: string[] = [];
  if (selection.mode === "selected") {
    for (const requested of selection.properties) {
      const found = props.find(
        (prop) =>
          prop.namespace === requested.namespace &&
          prop.name === requested.name,
      );
      if (found) known.push(found.xml);
      else unknown.push(emptyPropXml(requested.namespace, requested.name));
    }
  } else if (selection.mode === "names") {
    for (const prop of props) known.push(prop.emptyXml);
  } else {
    for (const prop of props) known.push(prop.xml);
  }
  let out = `<D:response><D:href>${escapeXml(href)}</D:href>`;
  if (known.length) {
    out += `<D:propstat><D:prop>${known.join("")}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
  }
  if (unknown.length) {
    out += `<D:propstat><D:prop>${unknown.join("")}</D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>`;
  }
  out += "</D:response>";
  return out;
}
function collectionProps(
  collection: CalDavCollection,
  ctag: string,
): XmlProp[] {
  const spec = CALDAV_COLLECTION_SPEC[collection];
  const privileges = [
    "read",
    "write-content",
    "bind",
    ...(CALDAV_METHODS.includes("DELETE") ? ["unbind"] : []),
  ]
    .map((name) => `<D:privilege><D:${name}/></D:privilege>`)
    .join("");
  const reports = ["calendar-query", "calendar-multiget"]
    .map(
      (name) =>
        `<D:supported-report><D:report><C:${name}/></D:report></D:supported-report>`,
    )
    .join("");
  return [
    textProp(DAV, "displayname", spec.displayName),
    textProp(APPLE_ICAL, "calendar-color", spec.color),
    textProp(CS, "getctag", ctag),
    xmlProp(DAV, "resourcetype", "<D:collection/><C:calendar/>"),
    xmlProp(
      CALDAV,
      "supported-calendar-component-set",
      `<C:comp name="${escapeXmlAttr(spec.component.toUpperCase())}"/>`,
    ),
    xmlProp(DAV, "current-user-privilege-set", privileges),
    xmlProp(DAV, "supported-report-set", reports),
  ];
}
function resourceMetadataProps(resource: CalDavResourceMetadata): XmlProp[] {
  return [
    xmlProp(DAV, "resourcetype"),
    textProp(DAV, "getcontenttype", "text/calendar; charset=utf-8"),
    textProp(DAV, "getetag", resource.etag),
    textProp(DAV, "getcontentlength", String(resource.byteLength)),
  ];
}
function resourceProps(
  resource: CalDavResource,
  calendarData = false,
): XmlProp[] {
  const props = resourceMetadataProps({
    filename: resource.filename,
    etag: resource.etag,
    byteLength: textEncoder.encode(resource.body).byteLength,
  });
  if (calendarData)
    props.push(textProp(CALDAV, "calendar-data", resource.body));
  return props;
}
function principalProperties(): XmlProp[] {
  const hrefProp = (namespace: string, name: string, href: string) =>
    xmlProp(namespace, name, `<D:href>${escapeXml(href)}</D:href>`);
  return [
    textProp(DAV, "displayname", "Cubby"),
    hrefProp(DAV, "current-user-principal", `${CALDAV_BASE}/principals/me/`),
    hrefProp(DAV, "principal-URL", `${CALDAV_BASE}/principals/me/`),
    hrefProp(CALDAV, "calendar-home-set", `${CALDAV_BASE}/calendars/me/`),
  ];
}
function parseXml(body: string): Element {
  if (/<!DOCTYPE|<!ENTITY/i.test(body))
    throw new CalDavError(400, "DTD and entities are unsupported");
  let document: Document;
  try {
    document = new DOMParser({
      onError() {
        throw new Error("Malformed XML");
      },
    }).parseFromString(body, "application/xml");
  } catch {
    throw new CalDavError(400, "Malformed XML");
  }
  const root = documentRoot(document);
  const stack = [{ node: root, depth: 0 }];
  let count = 0;
  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    count += current.node.childNodes.length + 1;
    if (count > 10_000 || current.depth > 32)
      throw new CalDavError(400, "XML exceeds complexity limit");
    stack.push(
      ...children(current.node).map((node) => ({
        node,
        depth: current.depth + 1,
      })),
    );
  }
  return root;
}
function selectProperties(root: Element): Selection {
  const selectors = children(root).filter(
    (node) =>
      node.namespaceURI === DAV &&
      ["prop", "allprop", "propname"].includes(node.localName ?? ""),
  );
  if (!selectors.length) return ALL;
  if (selectors.length !== 1)
    throw new CalDavError(400, "Expected one property selector");
  const selector = selectors[0];
  if (!selector) throw new CalDavError(400, "Missing property selector");
  if (is(selector, DAV, "allprop")) return ALL;
  if (is(selector, DAV, "propname")) return { mode: "names", properties: [] };
  const properties = children(selector).map((node) => {
    if (
      children(node).length ||
      Array.from(node.attributes).some(
        (attribute) =>
          attribute.namespaceURI !== "http://www.w3.org/2000/xmlns/",
      )
    )
      throw new CalDavError(
        403,
        "Property transformations are unsupported",
        "supported-filter",
      );
    return {
      namespace: node.namespaceURI ?? "",
      name: node.localName ?? node.nodeName,
    };
  });
  return { mode: "selected", properties };
}
function parseDate(value: string | null): string | undefined {
  if (value === null) return undefined;
  if (!/^\d{8}T\d{6}Z$/.test(value))
    throw new CalDavError(
      400,
      "Time range requires UTC timestamps",
      "valid-filter",
    );
  const date = new Date(
    value.replace(
      /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
      "$1-$2-$3T$4:$5:$6.000Z",
    ),
  );
  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().replace(/[-:]/g, "").replace(".000", "") !== value
  )
    throw new CalDavError(400, "Invalid time range", "valid-filter");
  return date.toISOString();
}
function onlyElement(nodes: Element[]): Element {
  const node = nodes[0];
  if (nodes.length !== 1 || !node)
    throw new CalDavError(
      403,
      "Expected one filter component",
      "supported-filter",
    );
  return node;
}
function filterAttributes(node: Element, supported: string[]): void {
  for (const attribute of Array.from(node.attributes)) {
    if (attribute.namespaceURI === "http://www.w3.org/2000/xmlns/") continue;
    if (attribute.namespaceURI || !supported.includes(attribute.name))
      throw new CalDavError(
        403,
        "Unsupported filter attribute",
        "supported-filter",
      );
  }
}
function unsupportedFilter(message: string): never {
  throw new CalDavError(403, message, "supported-filter");
}
function componentFilter(parent: Element, names: string[]): Element {
  const node = onlyElement(children(parent));
  filterAttributes(node, ["name"]);
  if (
    !is(node, CALDAV, "comp-filter") ||
    !names.includes(node.getAttribute("name") ?? "")
  )
    unsupportedFilter(`Expected ${names.join(" or ")} filter`);
  return node;
}
type TimeRange = { start?: string; end?: string };
function timeRange(node: Element): TimeRange {
  if (!is(node, CALDAV, "time-range") || children(node).length)
    unsupportedFilter("Only time ranges are supported");
  filterAttributes(node, ["start", "end"]);
  const start = parseDate(node.getAttribute("start"));
  const end = parseDate(node.getAttribute("end"));
  if ((!start && !end) || (start && end && start >= end))
    throw new CalDavError(400, "Invalid time range", "valid-filter");
  return { start, end };
}
/** Sibling reminder filters must all hold (RFC 4791 §9.7.1). */
type TodoFilter =
  | { kind: "time-range"; range: TimeRange }
  | { kind: "completed-undefined" }
  | { kind: "completed-range"; range: TimeRange }
  | { kind: "status"; text: string; negate: boolean; exact: boolean };
type CalendarQuery =
  | { component: "vevent"; range?: TimeRange }
  | { component: "vtodo"; filters: TodoFilter[] };
function todoPropFilter(node: Element): TodoFilter {
  filterAttributes(node, ["name"]);
  const name = node.getAttribute("name")?.toUpperCase();
  const kids = children(node);
  if (name === "COMPLETED") {
    if (!kids.length) return { kind: "completed-range", range: {} };
    const test = onlyElement(kids);
    if (is(test, CALDAV, "is-not-defined") && !children(test).length) {
      filterAttributes(test, []);
      return { kind: "completed-undefined" };
    }
    return { kind: "completed-range", range: timeRange(test) };
  }
  const test = onlyElement(kids);
  if (name !== "STATUS" || !is(test, CALDAV, "text-match"))
    unsupportedFilter(
      "Only COMPLETED and STATUS reminder filters are supported",
    );
  filterAttributes(test, ["negate-condition", "collation"]);
  const collation = test.getAttribute("collation") || "i;ascii-casemap";
  if (collation !== "i;ascii-casemap" && collation !== "i;octet")
    throw new CalDavError(403, "Unsupported collation", "supported-collation");
  return {
    kind: "status",
    text: test.textContent ?? "",
    negate: test.getAttribute("negate-condition") === "yes",
    exact: collation === "i;octet",
  };
}
/** Null when the query names the other component: it matches nothing here. */
function calendarQuery(
  root: Element,
  component: CalDavComponent,
): CalendarQuery | null {
  const filter = onlyElement(
    children(root).filter((node) => is(node, CALDAV, "filter")),
  );
  filterAttributes(filter, []);
  const calendar = componentFilter(filter, ["VCALENDAR"]);
  const item = componentFilter(calendar, ["VEVENT", "VTODO"]);
  if (item.getAttribute("name") !== component.toUpperCase()) return null;
  const tests = children(item);
  if (component === "vevent")
    return {
      component,
      range: tests.length ? timeRange(onlyElement(tests)) : undefined,
    };
  return {
    component,
    filters: tests.map((node) =>
      is(node, CALDAV, "prop-filter")
        ? todoPropFilter(node)
        : { kind: "time-range", range: timeRange(node) },
    ),
  };
}
function instantIn(instant: string, range: TimeRange): boolean {
  return (
    (!range.start || range.start <= instant) &&
    (!range.end || instant < range.end)
  );
}
/** Evaluated over the same facts the VTODO renders, including undated reminders. */
function todoMatches(resource: CalDavResource, filters: TodoFilter[]) {
  if (resource.projection.entity !== "task") return false;
  const completed = todoCompletedAt(resource.projection)?.toISOString() ?? null;
  return filters.every((filter) => {
    switch (filter.kind) {
      case "time-range":
        if (resource.start === null || resource.end === null)
          return completed === null || instantIn(completed, filter.range);
        return (
          (!filter.range.start || resource.end > filter.range.start) &&
          (!filter.range.end || resource.start < filter.range.end)
        );
      case "completed-undefined":
        return completed === null;
      case "completed-range":
        return completed !== null && instantIn(completed, filter.range);
      case "status": {
        const status = completed ? "COMPLETED" : "NEEDS-ACTION";
        const matched = filter.exact
          ? status.includes(filter.text)
          : status.includes(filter.text.toUpperCase());
        return matched !== filter.negate;
      }
    }
    return false;
  });
}
async function requestBody(request: Request): Promise<string> {
  if (Number(request.headers.get("content-length") ?? 0) > 1_000_000)
    throw new CalDavError(413, "Payload too large");
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > 1_000_000) {
        await reader.cancel();
        throw new CalDavError(413, "Payload too large");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = concatBytes(chunks);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    throw new CalDavError(400, "Invalid UTF-8");
  }
}
async function propfind(
  request: Request,
  target: CalDavTarget,
  backend: CalDavHttpBackend,
  actorId: UserId,
): Promise<Response> {
  const depth = request.headers.get("depth") ?? "infinity";
  if (depth !== "0" && depth !== "1")
    throw new CalDavError(
      403,
      "Only depth 0 and 1 are supported",
      "propfind-finite-depth",
    );
  const body = await requestBody(request);
  const root = body.trim() ? parseXml(body) : null;
  if (
    root &&
    (!is(root, DAV, "propfind") ||
      children(root).some(
        (node) =>
          node.namespaceURI !== DAV ||
          !["prop", "allprop", "propname"].includes(node.localName ?? ""),
      ))
  )
    throw new CalDavError(400, "Invalid PROPFIND");
  const selection = root ? selectProperties(root) : ALL;
  const entry = (href: string, props: readonly XmlProp[]) =>
    propResponse(href, props, selection);
  switch (target.root) {
    case "base":
      return multistatus([
        entry(hrefFor(), [
          xmlProp(DAV, "resourcetype", "<D:collection/>"),
          // Calendar.app requests home discovery directly on the account URL.
          ...principalProperties(),
        ]),
      ]);
    case "principal":
      return multistatus([
        entry(`${CALDAV_BASE}/principals/me/`, [
          ...principalProperties(),
          xmlProp(DAV, "resourcetype", "<D:principal/>"),
        ]),
      ]);
    case "home":
      return multistatus([
        entry(`${CALDAV_BASE}/calendars/me/`, [
          xmlProp(DAV, "resourcetype", "<D:collection/>"),
        ]),
        ...(depth === "1"
          ? CALDAV_COLLECTION_NAMES.map((collection) =>
              entry(
                hrefFor(collection),
                collectionProps(collection, backend.ctag()),
              ),
            )
          : []),
      ]);
    case "collection": {
      const entries = [
        entry(
          hrefFor(target.collection),
          collectionProps(target.collection, backend.ctag()),
        ),
      ];
      if (depth === "1") {
        const resources = await withTrace("caldav.lookup", async () =>
          backend.listMetadata
            ? backend.listMetadata(target.collection, actorId)
            : backend.list(target.collection, actorId).map((resource) => ({
                filename: resource.filename,
                etag: resource.etag,
                byteLength: textEncoder.encode(resource.body).byteLength,
              })),
        );
        for (const resource of resources) {
          entries.push(
            entry(
              hrefFor(target.collection, resource.filename),
              resourceMetadataProps(resource),
            ),
          );
        }
      }
      return multistatus(entries);
    }
    case "resource": {
      const resource = await withTrace("caldav.lookup", async () => {
        if (backend.getMetadata) {
          return backend.getMetadata(
            target.collection,
            target.filename,
            actorId,
          );
        }
        const full = backend.get(target.collection, target.filename, actorId);
        return full
          ? {
              filename: full.filename,
              etag: full.etag,
              byteLength: textEncoder.encode(full.body).byteLength,
            }
          : null;
      });
      if (!resource) throw new CalDavError(404, "Resource does not exist");
      return multistatus([
        entry(
          hrefFor(target.collection, target.filename),
          resourceMetadataProps(resource),
        ),
      ]);
    }
  }
}
async function report(
  request: Request,
  target: CalDavTarget,
  backend: CalDavBackend,
  actorId: UserId,
): Promise<Response> {
  if (target.root !== "collection")
    throw new CalDavError(
      400,
      "REPORT requires a calendar collection",
      "supported-report",
    );
  const root = parseXml(await requestBody(request));
  const query = is(root, CALDAV, "calendar-query");
  if (!query && !is(root, CALDAV, "calendar-multiget"))
    throw new CalDavError(403, "Unsupported report", "supported-report");
  const allowed = (node: Element) =>
    is(node, DAV, "prop") ||
    (query ? is(node, CALDAV, "filter") : is(node, DAV, "href"));
  if (children(root).some((node) => !allowed(node)))
    throw new CalDavError(
      403,
      "Unsupported report filter or timezone",
      "supported-filter",
    );
  const selection = selectProperties(root);
  const entry = (resource: CalDavResource) =>
    propResponse(
      hrefFor(target.collection, resource.filename),
      resourceProps(resource, true),
      selection,
    );
  if (query) {
    const filter = calendarQuery(
      root,
      CALDAV_COLLECTION_SPEC[target.collection].component,
    );
    if (!filter) return multistatus([]);
    const resources = await withTrace("caldav.lookup", async () =>
      filter.component === "vevent"
        ? backend.list(target.collection, actorId, filter.range)
        : backend
            .list(target.collection, actorId)
            .filter((resource) => todoMatches(resource, filter.filters)),
    );
    return multistatus(resources.map(entry));
  }
  const hrefs = children(root).filter((node) => is(node, DAV, "href"));
  if (!hrefs.length)
    throw new CalDavError(400, "Multiget requires resource hrefs");
  return multistatus(
    await withTrace("caldav.lookup", async () =>
      hrefs.map((node) => {
        const href = node.textContent?.trim() ?? "";
        // A malformed href (unparseable URL, invalid percent-encoding) is a
        // per-resource client error, not a whole-request failure — RFC 4791
        // §7.9 reports it as a 404 status element for that href alone.
        let candidate: CalDavTarget | null;
        try {
          const url = new URL(href, request.url);
          if (url.origin !== new URL(request.url).origin)
            return statusResponse(href);
          candidate = calDavTarget(url);
        } catch {
          return statusResponse(href);
        }
        if (
          candidate?.root !== "resource" ||
          candidate.collection !== target.collection
        )
          return statusResponse(href);
        const resource = backend.get(
          candidate.collection,
          candidate.filename,
          actorId,
        );
        return resource ? entry(resource) : statusResponse(href);
      }),
    ),
  );
}
async function read(
  request: Request,
  target: CalDavTarget,
  backend: CalDavBackend,
  actorId: UserId,
): Promise<Response> {
  if (target.root !== "resource") throw new CalDavError(404, "Not found");
  const resource = await withTrace("caldav.lookup", async () =>
    backend.get(target.collection, target.filename, actorId),
  );
  if (!resource) throw new CalDavError(404, "Not found");
  const headers = {
    "Content-Type": "text/calendar; charset=utf-8",
    ETag: resource.etag,
    "Cache-Control": "private, no-cache",
  };
  if (etagMatches(request.headers.get("if-none-match"), resource.etag))
    return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : resource.body, {
    headers,
  });
}
async function write(
  request: Request,
  target: CalDavTarget,
  backend: CalDavBackend,
  actorId: UserId,
): Promise<Response> {
  if (target.root !== "resource" || !target.filename.endsWith(".ics"))
    throw new CalDavError(409, "Write requires an .ics resource path");
  const body = await requestBody(request);
  let input;
  try {
    input = parseCalDavInput(body, target.collection);
  } catch (error) {
    throw new CalDavError(
      400,
      error instanceof Error ? error.message : "Invalid event",
      "valid-calendar-data",
    );
  }
  const result = await backend.write({
    actorId,
    collection: target.collection,
    filename: target.filename,
    input,
    ifMatch: request.headers.get("if-match"),
    ifNoneMatch: request.headers.get("if-none-match"),
    body,
  });
  return new Response(null, {
    status: result.status,
    headers: result.etag ? { ETag: result.etag } : undefined,
  });
}
/** The backend is DO-only; reads never open PostgreSQL. */
export function createCalDavHandler(
  backend: CalDavHttpBackend,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      const url = new URL(request.url);
      if (url.protocol !== "https:")
        throw new CalDavError(400, "HTTPS is required");
      const early = calDavProtocolResponse(request);
      if (early) return early;
      const target = calDavTarget(url);
      if (!target) throw new CalDavError(404, "Not found");
      const actorId = await backend.authenticate(
        request.headers.get("authorization"),
      );
      if (!actorId)
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Basic realm="Cubby Calendar"',
            "Cache-Control": "no-store",
          },
        });
      if (!CALDAV_METHODS.includes(request.method))
        return new Response(
          request.method === "DELETE"
            ? "Delete events in Cubby."
            : "Method not allowed",
          {
            status: 405,
            headers: { Allow: CALDAV_ALLOW },
          },
        );
      if (!backend.ready())
        return new Response("Calendar is initializing", {
          status: 503,
          headers: { "Retry-After": "30" },
        });
      const actor = userId.parse(actorId);
      switch (request.method) {
        case "PROPFIND":
          return await propfind(request, target, backend, actor);
        case "REPORT":
          return await report(request, target, backend, actor);
        case "GET":
        case "HEAD":
          return await read(request, target, backend, actor);
        case "PUT":
          return await write(request, target, backend, actor);
        default:
          return new Response("Method not allowed", {
            status: 405,
            headers: { Allow: CALDAV_ALLOW },
          });
      }
    } catch (error) {
      if (error instanceof CalDavError)
        return davError(
          error.status,
          error.condition ?? "conflict",
          error.message,
        );
      // Anything else (an uncertain-write marker from a failed DO `write()`,
      // a thrown non-CalDavError) would otherwise vanish behind the generic
      // 503 with no trace in logs/Sentry.
      log.error("unhandled", {
        method: request.method,
        path: new URL(request.url).pathname,
        error,
      });
      return new Response(
        `Calendar temporarily unavailable: ${getErrorMessage(error)}`,
        {
          status: 503,
          headers: { "Retry-After": "30" },
        },
      );
    }
  };
}
