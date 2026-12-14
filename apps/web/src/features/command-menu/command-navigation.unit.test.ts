import { expect, it } from "vite-plus/test";

import {
  commandPageLabel,
  recentCommandPages,
  uniqueCommandPages,
} from "./command-navigation";

it("deduplicates the Runs alias and recent destinations without merging distinct namesakes", () => {
  const pages = uniqueCommandPages([
    { label: "Runs", to: "/runs" },
    { label: "Runs", to: "/system/runs" },
    { label: "Archive", to: "/first/archive" },
    { label: "Archive", to: "/second/archive" },
    { label: "Runs", to: "/system/runs" },
  ]);
  expect(pages.map((page) => page.to)).toEqual([
    "/system/runs",
    "/first/archive",
    "/second/archive",
  ]);
  expect(
    recentCommandPages(pages, ["/runs", "/system/runs", "/first/archive"]).map(
      (page) => page.to,
    ),
  ).toEqual(["/system/runs", "/first/archive"]);
  expect(commandPageLabel(pages[1]!, pages)).toBe("Archive · /first/archive");
  expect(commandPageLabel(pages[2]!, pages)).toBe("Archive · /second/archive");
});
