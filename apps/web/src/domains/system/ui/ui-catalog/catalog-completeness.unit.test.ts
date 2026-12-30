import { existsSync, globSync } from "node:fs";
import { join } from "node:path";

import componentMap from "@cubby/schemas/golden-vectors/component-map.json";
import { expect, it } from "vite-plus/test";

import { NON_VISUAL_UI_FILES, UI_SPECIMENS } from "./catalog";

const src = join(import.meta.dirname, "../../../..");

it("registers every ui/ component file exactly once", () => {
  const onDisk = globSync("ui/**/*.tsx", { cwd: src })
    .filter((file) => !file.endsWith(".test.tsx") && !file.endsWith(".gen.tsx"))
    .sort();
  const registered = [
    ...UI_SPECIMENS.flatMap((specimen) => specimen.files),
    ...NON_VISUAL_UI_FILES.map((entry) => entry.file),
  ];
  const known = new Set(registered);
  const present = new Set(onDisk);

  expect(onDisk.length).toBeGreaterThan(0);
  expect(onDisk.filter((file) => !known.has(file))).toEqual([]);
  expect(registered.filter((file) => !present.has(file))).toEqual([]);
  expect(
    registered.filter((file, index) => registered.indexOf(file) !== index),
  ).toEqual([]);
  // Domain components are chosen by hand, so only their paths can go stale.
  const sources = UI_SPECIMENS.flatMap(({ sourceFiles = [] }) => sourceFiles);
  expect(sources.filter((file) => !existsSync(join(src, file)))).toEqual([]);
  expect(sources).toContain("domains/color/ui/color-swatch.tsx");
  expect(new Set(UI_SPECIMENS.map((specimen) => specimen.id)).size).toBe(
    UI_SPECIMENS.length,
  );
});

/**
 * `packages/schemas/golden-vectors/component-map.json` pairs each core
 * component file with its Apple counterpart, or says why it stands alone.
 * The Apple half is held by `DesignSystemCatalogCompletenessTests`.
 */
it("maps every ui/ component file to Apple or says why it is web only", () => {
  const onDisk = globSync("ui/**/*.tsx", { cwd: src })
    .filter((file) => !file.endsWith(".test.tsx") && !file.endsWith(".gen.tsx"))
    .map((file) => file.replace(/\.tsx$/, ""));
  const mapped = componentMap.flatMap((entry) => entry.web ?? []);
  const known = new Set(mapped);

  expect(onDisk.filter((file) => !known.has(file))).toEqual([]);
  expect(
    mapped.filter((file) => !existsSync(join(src, `${file}.tsx`))),
  ).toEqual([]);
  // A pair names both platforms; anything else gives its reason.
  expect(
    componentMap.filter((entry) =>
      entry.web?.length && entry.apple?.length ? entry.only : !entry.only,
    ),
  ).toEqual([]);
});
