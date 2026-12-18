import { browserEvidenceRef } from "@cubby/schemas/browser-repair";
import { expect, it } from "vite-plus/test";

import { stagedImageEvidence } from "./staged-image-evidence";

it("attributes staged keys to the observed command and refuses competing sources in either order", async () => {
  const page = (id: string, ...keys: string[]) => ({
    id,
    observation: { images: keys.map((stagedMediaKey) => ({ stagedMediaKey })) },
  });
  const rows = [
    page("one", "blue", "blue", "shared"),
    page("two", "red", "shared"),
    page("three", "shared"),
    { id: "empty", observation: null },
  ];
  const expected = new Map([
    ["blue", await browserEvidenceRef("one")],
    ["red", await browserEvidenceRef("two")],
  ]);
  expect(expected.get("red")).not.toBe(expected.get("blue"));
  expect(await stagedImageEvidence(rows)).toEqual(expected);
  expect(await stagedImageEvidence(rows.reverse())).toEqual(expected);
});
