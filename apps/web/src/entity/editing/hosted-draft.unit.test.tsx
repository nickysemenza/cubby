import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { setMutationAttemptActorScope } from "~/integrations/tanstack-query/mutation-attempt";

import {
  hostedDraftKey,
  readHostedDraft,
  saveHostedDraft,
} from "./hosted-draft";

const request = {
  entity: "product",
  operation: "update",
  intent: "full",
  record: { id: "PRD-4K7M" },
};

function draftKey() {
  const key = hostedDraftKey(request);
  if (key === null) throw new Error("Hosted draft key missing");
  return key;
}

beforeEach(() => {
  document.documentElement.setAttribute("data-hosted-records", "");
  setMutationAttemptActorScope("user-a");
});

afterEach(() => {
  document.documentElement.removeAttribute("data-hosted-records");
  setMutationAttemptActorScope(null);
  localStorage.clear();
  vi.useRealTimers();
});

describe("hosted draft", () => {
  it("keys only a signed-in user's record editor inside hosted records", () => {
    const key = draftKey();
    setMutationAttemptActorScope("user-b");
    expect(hostedDraftKey(request)).not.toBe(key);
    setMutationAttemptActorScope(null);
    expect(hostedDraftKey(request)).toBeNull();
    setMutationAttemptActorScope("user-a");
    expect(hostedDraftKey({ ...request, operation: "create" })).toBeNull();
    expect(hostedDraftKey({ ...request, fieldScope: "name" })).toBeNull();
    document.documentElement.removeAttribute("data-hosted-records");
    expect(hostedDraftKey(request)).toBeNull();
  });

  it("restores changed, cleared and date values but never a file", () => {
    const key = draftKey();
    const day = new Date("2026-09-01T00:00:00.000Z");
    saveHostedDraft(
      key,
      {
        name: "Example",
        notes: "New",
        brand: undefined,
        day,
        photo: new File(["x"], "x.png"),
        photos: [new File(["x"], "y.png")],
      },
      { name: "Example", notes: "Old", brand: "Example Co" },
    );
    const draft = readHostedDraft(key, {})?.values;
    expect(draft).toEqual({ notes: "New", brand: undefined, day });
    expect(Object.keys(draft ?? {})).toContain("brand");
  });

  it("names a restored field the record has since changed", () => {
    const key = draftKey();
    const started = { name: "A", notes: "Old" };
    const now = { name: "A", notes: "Theirs" };
    const edited = { name: "B", notes: "Mine" };
    saveHostedDraft(key, edited, started);
    expect(readHostedDraft(key, started)?.outdated.size).toBe(0);
    const draft = readHostedDraft(key, now);
    expect(draft?.values).toEqual(edited);
    expect([...(draft?.outdated.keys() ?? [])]).toEqual(["notes"]);
    // Typing on after the restore must not make the newer value the base.
    saveHostedDraft(
      key,
      { ...edited, notes: "Mine too" },
      now,
      draft?.outdated,
    );
    expect([...(readHostedDraft(key, now)?.outdated.keys() ?? [])]).toEqual([
      "notes",
    ]);
  });

  it("removes a draft once nothing differs or it is a week old", () => {
    const key = draftKey();
    saveHostedDraft(key, { name: "B" }, { name: "A" });
    saveHostedDraft(key, { name: "A" }, { name: "A" });
    expect(localStorage.getItem(key)).toBeNull();

    vi.useFakeTimers({ now: new Date("2026-09-01T00:00:00Z") });
    saveHostedDraft(key, { name: "B" }, { name: "A" });
    vi.setSystemTime(new Date("2026-09-08T00:00:01Z"));
    expect(readHostedDraft(key, {})).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
  });
});
