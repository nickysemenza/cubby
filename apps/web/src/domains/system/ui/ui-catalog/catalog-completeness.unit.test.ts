import { existsSync, globSync } from "node:fs";
import { join } from "node:path";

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
