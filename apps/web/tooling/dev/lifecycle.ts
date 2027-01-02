import type { Plugin, PreviewServer, ViteDevServer } from "vite";

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function attachDevLifecycle(server: ViteDevServer | PreviewServer): void {
  const supervisorPid = Number(process.env.CUBBY_DEV_SUPERVISOR_PID);
  if (!Number.isSafeInteger(supervisorPid) || supervisorPid <= 0) return;
  // Agents use previews and forget them; a member's HMR session waits longer.
  const idleMinutes = Number(
    process.env.CUBBY_DEV_IDLE_MINUTES || ("watcher" in server ? 15 : 5),
  );
  let lastActivity = Date.now();
  const touch = () => {
    lastActivity = Date.now();
  };
  server.middlewares.use((req, _res, next) => {
    // Miniflare reserves /cdn-cgi/* before our Worker sees it. Pass
    // local image requests through to the Worker's R2 adapter.
    if (req.url?.startsWith("/cdn-cgi/image/")) {
      req.url = req.url.replace("/cdn-cgi/image/", "/__dev/image/");
      req.originalUrl = req.url;
    }
    touch();
    next();
  });
  if ("watcher" in server) {
    server.watcher.on("all", touch);
  }
  const timer = setInterval(() => {
    if (!processAlive(supervisorPid)) {
      clearInterval(timer);
      server.config.logger.warn(
        "[dev] Supervisor exited; closing the orphaned runtime",
      );
      // Closing disposes Miniflare, which stops its workerd children.
      const exit = () => process.exit(0);
      setTimeout(exit, 10_000).unref();
      void server.close().finally(exit);
    } else if (
      idleMinutes > 0 &&
      Date.now() - lastActivity > idleMinutes * 60_000
    ) {
      clearInterval(timer);
      server.config.logger.warn(
        `[dev] No requests${"watcher" in server ? " or file changes" : ""} for ${idleMinutes} min; stopping. pnpm dev${"watcher" in server ? "" : " preview"} starts it again.`,
      );
      process.kill(supervisorPid, "SIGTERM");
    }
  }, 15_000);
  timer.unref();
  server.httpServer?.once("close", () => clearInterval(timer));
}

/**
 * Ends a supervised `vite dev` or `vite preview` runtime that nobody is using.
 * Activity is an HTTP request (or a watched file change in dev); an open HMR
 * socket alone is not, since forgotten preview panes and test browsers hold
 * one indefinitely. Idle asks the supervisor to stop so the session manifest
 * records it. A runtime whose supervisor was SIGKILLed has no one left to stop
 * it, so it closes itself.
 */
export function devLifecycle(): Plugin {
  return {
    name: "cubby-dev-lifecycle",
    enforce: "pre",
    configureServer(server) {
      attachDevLifecycle(server);
    },
    configurePreviewServer(server) {
      attachDevLifecycle(server);
    },
  };
}
