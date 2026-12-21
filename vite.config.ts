import { defineConfig } from "vite-plus";
import { fmt, staged } from "./tools/vite/fmt.ts";
import { lint } from "./tools/vite/lint.ts";
import { run } from "./tools/vite/tasks.ts";

export default defineConfig({
  run,
  staged,
  fmt,
  lint,
});
