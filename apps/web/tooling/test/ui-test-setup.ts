import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterAll, afterEach, vi } from "vite-plus/test";
import { toast } from "sonner";

import { MEMBER_WRITE_COOKIE } from "~/lib/read-consistency";
import { configureBrowserTestEnvironment } from "~/lib/test/browser-harness";

import { installUiBrowserApis } from "./ui-browser-apis";

// Testing Library's one second includes loading what the page imports on
// demand, which takes longer than that on a busy machine. This stays under the
// shortest test limit, so a missing element still names itself.
configure({ asyncUtilTimeout: 4_000 });

const restoreEnvironment =
  configureBrowserTestEnvironment(installUiBrowserApis);

function createMemoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

// Node 26 exposes an experimental global localStorage that is undefined unless
// started with --localstorage-file, shadowing jsdom's normal implementation.
// Install a standards-shaped in-memory store so persistence tests exercise the
// browser contract instead of depending on a Node process flag.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: createMemoryStorage(),
});

// Every step runs even when an earlier one throws: the ui project shares one
// jsdom document per worker (`isolate: false`), so a single failed unmount
// that skipped the DOM reset leaked its tree into every later file's queries
// ("Found multiple elements"). The first failure is still reported.
afterEach(() => {
  const errors: unknown[] = [];
  for (const step of [
    () => cleanup(),
    // Sonner keeps notifications outside the React tree. A later Toaster must
    // not replay another test's entity links without their query providers.
    () => toast.dismiss(),
    () => document.body.replaceChildren(),
    () => localStorage.clear(),
    () => sessionStorage.clear(),
    // A previous test's write cookie blocks badge snapshot hydration even
    // after clearing storage in this shared document.
    () => {
      document.cookie = `${MEMBER_WRITE_COOKIE}=; Path=/; Max-Age=0`;
    },
    () => vi.unstubAllGlobals(),
    () => vi.unstubAllEnvs(),
    () => vi.clearAllMocks(),
    () => vi.useRealTimers(),
  ]) {
    try {
      step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(errors, "ui test teardown failed");
});

// A synchronous test can render a `React.lazy` section (detail slots) and
// return while its chunk is still importing. The ui project reuses one
// environment and module graph across files (`isolate: false`), and Vitest
// rejects a worker's pending module requests when its run request ends, so
// an import still in flight then fails whichever file is running ("Cannot
// load ... after the environment was torn down"). Settle pending imports at
// the end of each file, after every tree has unmounted: settling after each
// test would instead render a resolved slot into the next test.
afterAll(async () => {
  try {
    await vi.dynamicImportSettled();
  } finally {
    restoreEnvironment();
  }
});
