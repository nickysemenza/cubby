import type { Reporter } from "vite-plus/test/node";

/** Ends a stuck run, naming its unfinished files and where each thread is. */
export const hangReporter = (minutes: number): Reporter => ({
  onInit: ({ state }) =>
    void setTimeout(() => {
      console.error(`Vitest is still running after ${minutes} minutes:`);
      for (const file of state.getTestModules()) {
        if (!["queued", "pending"].includes(file.state())) continue;
        const [test] = file.children.allTests("pending");
        console.error(file.moduleId, "last reported:", test?.fullName);
      }
      // Print only stacks: the report also holds the environment.
      const { workers } = process.report.getReport() as {
        workers: { javascriptStack: { stack?: string[] } }[];
      };
      for (const { javascriptStack } of workers)
        console.error("Thread:", javascriptStack.stack?.join("\n  "));
      process.kill(process.pid, "SIGKILL");
    }, minutes * 60_000).unref(),
});
