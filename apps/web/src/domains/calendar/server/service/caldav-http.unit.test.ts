import { userId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { DOMParser } from "@xmldom/xmldom";
import { describe, expect, it, vi } from "vite-plus/test";

import type { CalDavResource } from "../repo/caldav-types";
import { createCalDavHandler, type CalDavHttpBackend } from "./caldav-http";

const ACTOR = userId.parse("caldav-unit-user");
const ORIGIN = "https://calendar-unit.example";

function parseXmlStrict(xml: string) {
  return new DOMParser({
    onError(level, message) {
      throw new Error(`XML ${level}: ${message}`);
    },
  }).parseFromString(xml, "application/xml");
}

function makeResource(overrides: Partial<CalDavResource> = {}): CalDavResource {
  return {
    collection: "tasks",
    filename: "a&b<1>.ics",
    uid: "uid-1@calendar-unit.example",
    body: 'BEGIN:VCALENDAR\r\nSUMMARY:A & B < C > "D"\r\nEND:VCALENDAR\r\n',
    etag: '"etag-&<>"',
    start: "2026-09-07T00:00:00.000Z",
    end: "2026-09-08T00:00:00.000Z",
    projection: {
      entity: "task",
      id: testShortcode("task", "caldav-http-unit"),
      name: "A & B < C",
      dueDate: "2026-09-07",
      dueEndDate: "2026-09-08",
      status: "not_started",
      completedOn: null,
      topLevel: true,
      assigneeUserId: null,
      assigneeName: null,
      projectName: null,
      trade: null,
      subjectProductName: null,
      parentTaskName: null,
      subtaskCount: 0,
      doneSubtaskCount: 0,
      updatedAt: "2026-09-07T00:00:00.000Z",
    },
    ...overrides,
  };
}

function createBackend(overrides: Partial<CalDavHttpBackend> = {}) {
  const resource = makeResource();
  const byteLength = new TextEncoder().encode(resource.body).byteLength;
  const list = vi.fn(() => [resource]);
  const get = vi.fn(() => resource);
  const listMetadata = vi.fn(() => [
    { filename: resource.filename, etag: resource.etag, byteLength },
  ]);
  const getMetadata = vi.fn(() => ({
    filename: resource.filename,
    etag: resource.etag,
    byteLength,
  }));
  const backend: CalDavHttpBackend = {
    authenticate: vi.fn(async () => ACTOR),
    ready: () => true,
    ctag: () => "1-42",
    list,
    get,
    listMetadata,
    getMetadata,
    write: vi.fn(async () => ({ status: 204 })),
    ...overrides,
  };
  return {
    backend,
    resource,
    byteLength,
    list,
    get,
    listMetadata,
    getMetadata,
  };
}

describe("caldav-http string XML and metadata-only PROPFIND", () => {
  it("uses listMetadata/getMetadata on PROPFIND without calling full list/get and escapes XML cleanly", async () => {
    const {
      backend,
      resource,
      byteLength,
      list,
      get,
      listMetadata,
      getMetadata,
    } = createBackend();
    const handler = createCalDavHandler(backend);

    const collectionRes = await handler(
      new Request(`${ORIGIN}/api/caldav/calendars/me/tasks/`, {
        method: "PROPFIND",
        headers: { depth: "1" },
      }),
    );
    expect(collectionRes.status).toBe(207);
    expect(listMetadata).toHaveBeenCalledWith("tasks", ACTOR);
    expect(list).not.toHaveBeenCalled();

    const collectionXml = await collectionRes.text();
    const doc = parseXmlStrict(collectionXml);
    const responses = Array.from(
      doc.getElementsByTagNameNS("DAV:", "response"),
    );
    expect(responses).toHaveLength(2);
    const resourceResp = responses[1]!;
    expect(
      resourceResp.getElementsByTagNameNS("DAV:", "href")[0]?.textContent,
    ).toBe(
      `/api/caldav/calendars/me/tasks/${encodeURIComponent(resource.filename)}`,
    );
    expect(
      resourceResp.getElementsByTagNameNS("DAV:", "getetag")[0]?.textContent,
    ).toBe(resource.etag);
    expect(
      resourceResp.getElementsByTagNameNS("DAV:", "getcontentlength")[0]
        ?.textContent,
    ).toBe(String(byteLength));

    const itemRes = await handler(
      new Request(
        `${ORIGIN}/api/caldav/calendars/me/tasks/${encodeURIComponent(resource.filename)}`,
        { method: "PROPFIND", headers: { depth: "0" } },
      ),
    );
    expect(itemRes.status).toBe(207);
    expect(getMetadata).toHaveBeenCalledWith("tasks", resource.filename, ACTOR);
    expect(get).not.toHaveBeenCalled();
    parseXmlStrict(await itemRes.text());
  });

  it("handles propname and selected PROPFIND with known and custom-namespace unknown properties", async () => {
    const { backend } = createBackend();
    const handler = createCalDavHandler(backend);

    const propnameRes = await handler(
      new Request(`${ORIGIN}/api/caldav/calendars/me/tasks/`, {
        method: "PROPFIND",
        headers: { depth: "1", "content-type": "application/xml" },
        body: `<D:propfind xmlns:D="DAV:"><D:propname/></D:propfind>`,
      }),
    );
    expect(propnameRes.status).toBe(207);
    const propnameDoc = parseXmlStrict(await propnameRes.text());
    const etagNodes = propnameDoc.getElementsByTagNameNS("DAV:", "getetag");
    expect(etagNodes.length).toBe(1);
    expect(etagNodes[0]?.textContent).toBe("");

    const selectedRes = await handler(
      new Request(`${ORIGIN}/api/caldav/calendars/me/tasks/`, {
        method: "PROPFIND",
        headers: { depth: "1", "content-type": "application/xml" },
        body: `<D:propfind xmlns:D="DAV:" xmlns:X="urn:custom:x&amp;y"><D:prop><D:getetag/><X:missing/></D:prop></D:propfind>`,
      }),
    );
    expect(selectedRes.status).toBe(207);
    const selectedDoc = parseXmlStrict(await selectedRes.text());
    const missing = selectedDoc.getElementsByTagNameNS(
      "urn:custom:x&y",
      "missing",
    );
    expect(missing.length).toBe(2);
    const statuses = Array.from(
      selectedDoc.getElementsByTagNameNS("DAV:", "status"),
    ).map((node) => node.textContent);
    expect(statuses).toContain("HTTP/1.1 200 OK");
    expect(statuses).toContain("HTTP/1.1 404 Not Found");
  });

  it("escapes calendar-data and error descriptions cleanly in REPORT and preserves DELETE 405", async () => {
    const { backend, resource } = createBackend();
    const handler = createCalDavHandler(backend);

    const reportRes = await handler(
      new Request(`${ORIGIN}/api/caldav/calendars/me/tasks/`, {
        method: "REPORT",
        headers: { "content-type": "application/xml" },
        body: `<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:prop><D:getetag/><C:calendar-data/></D:prop><D:href>/api/caldav/calendars/me/tasks/${encodeURIComponent(resource.filename)}</D:href><D:href>/api/caldav/calendars/me/tasks/missing&amp;1.ics</D:href></C:calendar-multiget>`,
      }),
    );
    expect(reportRes.status).toBe(207);
    const reportDoc = parseXmlStrict(await reportRes.text());
    expect(
      reportDoc.getElementsByTagNameNS(
        "urn:ietf:params:xml:ns:caldav",
        "calendar-data",
      )[0]?.textContent,
    ).toBe(resource.body);

    const deleteRes = await handler(
      new Request(`${ORIGIN}/api/caldav/calendars/me/tasks/a.ics`, {
        method: "DELETE",
      }),
    );
    expect(deleteRes.status).toBe(405);
    expect(await deleteRes.text()).toBe("Delete events in Cubby.");
  });
});
