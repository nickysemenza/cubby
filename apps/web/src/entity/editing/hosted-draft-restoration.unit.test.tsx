import { cleanup, renderHook } from "@testing-library/react";
import { type FieldValues, useForm } from "react-hook-form";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { setMutationAttemptActorScope } from "~/integrations/tanstack-query/mutation-attempt";

import {
  hostedDraftKey,
  readHostedDraft,
  saveHostedDraft,
  useHostedDraft,
} from "./hosted-draft";

const request = {
  entity: "product",
  operation: "update",
  intent: "full",
  record: { id: "PRD-4K7M" },
};

beforeEach(() => {
  document.documentElement.setAttribute("data-hosted-records", "");
  setMutationAttemptActorScope("synthetic-editor");
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-hosted-records");
  setMutationAttemptActorScope(null);
  localStorage.clear();
});

it("prunes a draft field already saved elsewhere before it can replay on a later baseline", () => {
  const key = hostedDraftKey(request);
  if (!key) throw new Error("Missing hosted draft key");
  const original = { name: "Original name", notes: "Original note" };
  saveHostedDraft(
    key,
    { name: "Shared name", notes: "Local note" },
    original,
    undefined,
    "fresh-revision",
  );
  const fresh = { ...original, name: "Shared name" };
  const { result, unmount } = renderHook(() => {
    const form = useForm<FieldValues>({ defaultValues: fresh });
    useHostedDraft({
      open: true,
      dirty: form.formState.isDirty,
      form,
      request: { ...request, expectedRevision: "fresh-revision" },
    });
    return form;
  });
  expect(result.current.getValues()).toEqual({
    name: "Shared name",
    notes: "Local note",
  });
  unmount();
  expect(
    readHostedDraft(key, { ...original, name: "Later name" })?.values,
  ).toEqual({
    notes: "Local note",
  });
});
