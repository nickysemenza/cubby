/**
 * Cloudflare Dynamic Workers sandbox for Cubby Code Mode.
 *
 * Each script execution runs in a fresh network-isolated V8 isolate created
 * through `env.LOADER` with `globalOutbound: null`, no Worker bindings, and
 * explicit CPU/subrequest limits. Untrusted code is loaded as a separate ESM
 * module (`script.js`) after the trusted runner locks down globals and
 * installs the narrowed `tools` / output / `store` prelude.
 *
 * The only host capability exposed to the isolate is a single-method
 * `RpcTarget` (`DynamicSandboxHostBridge.exchange`) that validates every
 * message, enforces the host execution fence and allowlists, and feeds
 * `CodemodeSandboxBase` for deadlines, `AbortSignal`, call records, and
 * `pi-durable` deterministic replay. All durable state (`ScriptAdmission`,
 * `CodemodeStoreDoc`, nested tool journals) stays in the host Durable Object.
 */

import type {
  Rpc,
  WorkerLoader,
  WorkerLoaderWorkerCode,
} from "@cloudflare/workers-types";
import {
  CodemodeSandboxBase,
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_ITEMS,
  MAX_STORE_TOTAL_CHARS,
  MAX_STORE_VALUE_CHARS,
  type CodemodeError,
  type CodemodeOutputItem,
  type CodemodeSandboxBaseOptions,
  type HostToWorkerMessage,
  type VmStartData,
  type WorkerToHostMessage,
} from "@earendil-works/pi-codemode/portable";
import { env, RpcTarget } from "cloudflare:workers";

/** Default Dynamic Worker compatibility date aligned with the host Worker. */
const DEFAULT_COMPATIBILITY_DATE = "2026-09-19";
/** Default CPU ceiling (ms) per dynamic isolate execution. */
const DEFAULT_CPU_MS = 2_000;
/** Default subrequest ceiling per dynamic isolate execution. */
const DEFAULT_SUBREQUESTS = 128;
/** Bumped when runner-observable deterministic semantics change. */
const RUNNER_VERSION = 1;

export interface DynamicWorkerCodemodeSandboxOptions extends CodemodeSandboxBaseOptions {
  /** Cloudflare Worker Loader binding (`env.LOADER`). */
  loader: WorkerLoader;
  /** Compatibility date for spawned dynamic isolates. */
  compatibilityDate?: string;
  /** Per-execution CPU time limit enforced by workerd (ms). */
  cpuMs?: number;
  /** Per-execution subrequest limit enforced by workerd. */
  subRequests?: number;
  /** Host-side execution fence checked before admitting any tool call. */
  fence?: () => void | Promise<void>;
}

type HostReply = HostToWorkerMessage | { type: "stop" };

type IsolateStartData = {
  tools: VmStartData["tools"];
  globals: VmStartData["globals"];
  store: VmStartData["store"];
  deterministic?: VmStartData["deterministic"];
  fingerprint: string;
};

interface DynamicSandboxEntrypoint extends Rpc.WorkerEntrypointBranded {
  execute(
    data: IsolateStartData,
    bridge: DynamicSandboxHostBridge,
  ): Promise<void>;
}

interface VmEvents {
  message(message: unknown): void;
  failure(error: CodemodeError): void;
}

interface VmChannel {
  post(message: HostToWorkerMessage): void;
  stop(): Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** FNV-1a over UTF-16 code units, as 8 hex digits, to fingerprint the runner. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOutputItem(value: unknown): value is CodemodeOutputItem {
  if (!isRecord(value)) return false;
  if (value.type === "text") {
    return (
      typeof value.text === "string" &&
      (value.console === undefined || value.console === true)
    );
  }
  if (value.type === "image") {
    return typeof value.data === "string" && typeof value.mimeType === "string";
  }
  return false;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidDuring(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      isNonNegativeSafeInt(value.seq) &&
      isNonNegativeSafeInt(value.issued))
  );
}

function isValidWorkerMessage(value: unknown): value is WorkerToHostMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "call":
      return (
        typeof value.id === "number" &&
        Number.isSafeInteger(value.id) &&
        value.id >= 1 &&
        (value.target === "tool" || value.target === "global") &&
        typeof value.name === "string" &&
        (value.args === undefined || typeof value.args === "string")
      );
    case "output":
      return isOutputItem(value.item);
    case "done":
      if (!isValidDuring(value.during)) return false;
      if (value.ok === true) {
        return (
          (value.value === undefined || typeof value.value === "string") &&
          typeof value.writes === "string"
        );
      }
      if (value.ok === false) return typeof value.error === "string";
      return false;
    case "crash":
      return typeof value.message === "string";
    case "started":
      return typeof value.fingerprint === "string";
    case "idle":
      return (
        isNonNegativeSafeInt(value.seq) && isNonNegativeSafeInt(value.issued)
      );
    default:
      return false;
  }
}

function outputItemChars(item: CodemodeOutputItem): number {
  return item.type === "text" ? item.text.length : item.data.length;
}

/**
 * Narrowed RPC target passed into a dynamic isolate. It exposes no bindings,
 * storage, or database handles—only `exchange()` to deliver script messages
 * and receive host tool answers.
 */
class DynamicSandboxHostBridge extends RpcTarget {
  private readonly allowedTools: ReadonlySet<string>;
  private readonly allowedGlobals: ReadonlySet<string>;
  private readonly events: VmEvents;
  private readonly fence?: () => void | Promise<void>;
  private readonly pendingReplies: HostToWorkerMessage[] = [];
  private waiter: ((reply: HostReply) => void) | undefined;
  private stopped = false;
  private settled = false;
  private started = false;
  private outputItems = 0;
  private outputChars = 0;

  constructor(options: {
    tools: VmStartData["tools"];
    globals: VmStartData["globals"];
    events: VmEvents;
    fence?: () => void | Promise<void>;
  }) {
    super();
    this.allowedTools = new Set(options.tools.map((tool) => tool.name));
    this.allowedGlobals = new Set(options.globals.map((global) => global.name));
    this.events = options.events;
    this.fence = options.fence;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get isSettled(): boolean {
    return this.settled;
  }

  get hasStarted(): boolean {
    return this.started;
  }

  post(message: HostToWorkerMessage): void {
    if (this.stopped) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(message);
      return;
    }
    this.pendingReplies.push(message);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.pendingReplies.length = 0;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve({ type: "stop" });
    }
  }

  async exchange(messages: unknown): Promise<HostReply> {
    if (this.stopped || this.settled) return { type: "stop" };
    if (!Array.isArray(messages)) {
      this.failBridge("Dynamic sandbox sent a non-array message batch");
      return { type: "stop" };
    }
    for (const raw of messages) {
      if (this.stopped || this.settled) return { type: "stop" };
      if (!isValidWorkerMessage(raw)) {
        this.failBridge("Dynamic sandbox sent a malformed bridge message");
        return { type: "stop" };
      }
      const checked = await this.validateMessage(raw);
      if (!checked) return { type: "stop" };
      if (raw.type === "started") this.started = true;
      if (raw.type === "done" || raw.type === "crash") this.settled = true;
      this.events.message(raw);
    }
    if (this.stopped || this.settled) return { type: "stop" };
    const queued = this.pendingReplies.shift();
    if (queued) return queued;
    return new Promise<HostReply>((resolve) => {
      if (this.stopped || this.settled) {
        resolve({ type: "stop" });
        return;
      }
      this.waiter = resolve;
    });
  }

  private async validateMessage(
    message: WorkerToHostMessage,
  ): Promise<boolean> {
    if (message.type === "output") {
      this.outputItems += 1;
      this.outputChars += outputItemChars(message.item);
      if (
        this.outputItems > MAX_OUTPUT_ITEMS ||
        this.outputChars > MAX_OUTPUT_CHARS
      ) {
        this.failBridge("Script output exceeded host safety limits");
        return false;
      }
      return true;
    }
    if (message.type !== "call") return true;
    const allowed =
      message.target === "tool" ? this.allowedTools : this.allowedGlobals;
    if (!allowed.has(message.name)) {
      this.failBridge(
        `Dynamic sandbox requested undeclared ${message.target} "${message.name}"`,
      );
      return false;
    }
    if (message.args !== undefined) {
      try {
        JSON.parse(message.args);
      } catch {
        this.failBridge("Dynamic sandbox sent invalid JSON tool arguments");
        return false;
      }
    }
    if (message.target === "tool" && this.fence) {
      try {
        await this.fence();
      } catch (error) {
        this.settled = true;
        this.events.failure({
          kind: "aborted",
          message: `Execution fence refused tool call: ${errorMessage(error)}`,
        });
        return false;
      }
      if (this.stopped || this.settled) return false;
    }
    return true;
  }

  private failBridge(message: string): void {
    this.settled = true;
    this.events.failure({ kind: "sandbox", message });
  }
}

const IMAGE_HELPER_EXPECTS =
  'image expects a non-empty image URL string, an object with image_url, or an image block { type: "image", data, mimeType }';

/**
 * Trusted entrypoint module evaluated inside each fresh Dynamic Worker isolate.
 * Captures internal references before stripping disallowed globals and locking
 * down built-in prototypes, then dynamically imports `./script.js` and drives
 * the turn-based RPC protocol with the host DO.
 */
const RUNNER_MODULE_SOURCE = `import { WorkerEntrypoint } from "cloudflare:workers";

const DISALLOWED_GLOBALS = [
  "process",
  "require",
  "Buffer",
  "global",
  "fetch",
  "Request",
  "Response",
  "Headers",
  "WebSocket",
  "WebSocketPair",
  "WebSocketStream",
  "caches",
  "CacheStorage",
  "Cache",
  "EventSource",
  "HTMLRewriter",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "scheduler",
  "setImmediate",
  "clearImmediate",
  "navigator",
  "crypto",
  "Crypto",
  "SubtleCrypto",
  "WeakRef",
  "FinalizationRegistry",
  "Worker",
  "origin",
  "location",
  "reportError",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
  // Shadow queueMicrotask last: workerd's lazy process accessor reads it if touched.
  "queueMicrotask",
];

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function createDeterministicDate(HostDate, clock) {
  function DeterministicDate(...args) {
    if (!new.target) return new HostDate(clock.now).toString();
    if (args.length === 0) return new HostDate(clock.now);
    return new HostDate(...args);
  }
  DeterministicDate.prototype = HostDate.prototype;
  Object.setPrototypeOf(DeterministicDate, HostDate);
  Object.defineProperty(DeterministicDate, "now", {
    value: () => clock.now,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(DeterministicDate, "parse", {
    value: HostDate.parse.bind(HostDate),
    writable: false,
    configurable: false,
  });
  Object.defineProperty(DeterministicDate, "UTC", {
    value: HostDate.UTC.bind(HostDate),
    writable: false,
    configurable: false,
  });
  return DeterministicDate;
}

function shadowGlobal(name, value) {
  try {
    // Define directly without calling getOwnPropertyDescriptor first: workerd
    // attaches lazy initializers (e.g. process) that execute on descriptor lookup.
    Object.defineProperty(globalThis, name, {
      value,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    // Non-configurable platform globals cannot be redefined; globalOutbound: null
    // still enforces runtime isolation.
  }
}

function lockdownIntrinsics() {
  const OVERRIDABLE = new Set([
    "constructor",
    "name",
    "message",
    "toString",
    "toLocaleString",
    "valueOf",
    "toJSON",
  ]);
  const seen = new Set([globalThis]);
  const queue = [];
  const add = (value) => {
    if (
      (typeof value === "object" && value !== null) ||
      typeof value === "function"
    ) {
      if (!seen.has(value)) {
        seen.add(value);
        queue.push(value);
      }
    }
  };
  function allowOverride(object, key, value, enumerable) {
    const { get, set } = Object.getOwnPropertyDescriptor(
      {
        get accessor() {
          return value;
        },
        set accessor(next) {
          if (this === object) {
            throw new TypeError(
              "Cannot assign to read only property '" +
                String(key) +
                "' of a built-in",
            );
          }
          if (
            (typeof this !== "object" || this === null) &&
            typeof this !== "function"
          ) {
            return;
          }
          Object.defineProperty(this, key, {
            value: next,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        },
      },
      "accessor",
    );
    Object.defineProperty(object, key, {
      get,
      set,
      enumerable,
      configurable: false,
    });
    add(get);
    add(set);
  }

  for (const key of [
    "Object",
    "Function",
    "Array",
    "String",
    "Number",
    "Boolean",
    "Symbol",
    "BigInt",
    "Math",
    "Date",
    "RegExp",
    "JSON",
    "Promise",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "ReferenceError",
    "URIError",
    "EvalError",
    "AggregateError",
    "ArrayBuffer",
    "DataView",
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "Reflect",
    "Proxy",
    "URL",
    "URLSearchParams",
    "TextEncoder",
    "TextDecoder",
  ]) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    if (!desc) continue;
    add(desc.value);
    if ("value" in desc && desc.configurable) {
      Object.defineProperty(globalThis, key, {
        writable: false,
        configurable: false,
      });
    }
  }
  add(Object.getPrototypeOf(function* () {}));
  add(Object.getPrototypeOf(async function () {}));
  add(Object.getPrototypeOf(async function* () {}));
  add(Object.getPrototypeOf(Int8Array));
  add(Object.getPrototypeOf([][Symbol.iterator]()));
  add(Object.getPrototypeOf(new Map()[Symbol.iterator]()));
  add(Object.getPrototypeOf(new Set()[Symbol.iterator]()));
  add(Object.getPrototypeOf(""[Symbol.iterator]()));
  add(Object.getPrototypeOf(/a/[Symbol.matchAll]("")));

  while (queue.length > 0) {
    const object = queue.pop();
    const proto = Object.getPrototypeOf(object);
    if (proto && proto !== globalThis) add(proto);
    const descriptors = Object.getOwnPropertyDescriptors(object);
    for (const key of Reflect.ownKeys(descriptors)) {
      const descriptor = descriptors[key];
      if ("value" in descriptor) {
        add(descriptor.value);
        if (
          descriptor.writable &&
          descriptor.configurable &&
          (object === Object.prototype || OVERRIDABLE.has(key))
        ) {
          allowOverride(object, key, descriptor.value, descriptor.enumerable);
        }
      } else {
        add(descriptor.get);
        add(descriptor.set);
      }
    }
    try {
      Object.freeze(object);
    } catch {
      // Skip exotic objects that cannot be frozen.
    }
  }
}

export default class CodemodeIsolateEntrypoint extends WorkerEntrypoint {
  async execute(data, hostBridge) {
    const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
    const HostDate = globalThis.Date;
    const stringify = JSON.stringify;
    const parse = JSON.parse;
    const promiseThen = Promise.prototype.then;
    const ErrorCtor = Error;
    const TypeErrorCtor = TypeError;
    const RangeErrorCtor = RangeError;
    const MapCtor = Map;
    const SetCtor = Set;

    const deterministic = data.deterministic;
    const clock = deterministic
      ? {
          startedAt: deterministic.startedAt,
          now: deterministic.startedAt,
        }
      : null;

    if (clock) {
      const nextRandom = mulberry32((deterministic.seed ^ 0x9e3779b9) >>> 0);
      Object.defineProperty(Math, "random", {
        value: nextRandom,
        writable: false,
        configurable: false,
      });
      shadowGlobal("Date", createDeterministicDate(HostDate, clock));
      shadowGlobal(
        "performance",
        Object.freeze({
          now: () => clock.now - clock.startedAt,
          timeOrigin: clock.startedAt,
        }),
      );
    }

    for (const name of DISALLOWED_GLOBALS) {
      shadowGlobal(name, undefined);
    }

    const outgoing = [];
    const pending = new MapCtor();
    let nextId = 1;
    let issued = 0;
    let currentSeq = 0;
    let nextSeq = 1;
    let finished = false;
    const EXIT = Object.freeze({});

    function takeOutgoing() {
      return outgoing.splice(0);
    }

    function serialize(value) {
      return value === undefined ? undefined : stringify(value);
    }

    function errorText(error) {
      const head = error.message
        ? error.name + ": " + error.message
        : String(error.name);
      if (typeof error.stack !== "string") return head;
      const lines = error.stack
        .split("\\n")
        .filter((line) => line.trim() && !line.includes("runner.js"));
      if (lines.length === 0) return head;
      return lines[0].startsWith(head)
        ? lines.join("\\n")
        : [head, ...lines].join("\\n");
    }

    function format(value) {
      if (typeof value === "string") return value;
      if (value instanceof ErrorCtor) return errorText(value);
      if (typeof value === "number") return String(value);
      try {
        const json = stringify(value);
        return json === undefined ? String(value) : json;
      } catch {
        return String(value);
      }
    }

    function describeError(error) {
      try {
        if (error instanceof ErrorCtor) {
          return stringify({
            name: String(error.name),
            message: String(error.message),
            stack: errorText(error),
          });
        }
        return stringify({ message: String(format(error)) });
      } catch {
        return stringify({
          message: "The script threw a value that cannot be described",
        });
      }
    }

    function done(ok, payload, writes) {
      if (finished) return;
      finished = true;
      const during = clock
        ? { during: { seq: currentSeq, issued } }
        : {};
      if (ok) {
        outgoing.push({
          type: "done",
          ok: true,
          value: payload,
          writes: writes ?? "[]",
          ...during,
        });
      } else {
        outgoing.push({
          type: "done",
          ok: false,
          error: payload,
          ...during,
        });
      }
    }

    function caller(kind, name, spread) {
      return (...args) =>
        new Promise((resolve, reject) => {
          let json;
          try {
            json = serialize(spread ? args : args[0]);
          } catch (error) {
            reject(error);
            return;
          }
          const id = nextId++;
          issued++;
          pending.set(id, { resolve, reject });
          outgoing.push({
            type: "call",
            id,
            target: kind === "call" ? "tool" : "global",
            name,
            args: json,
          });
        });
    }

    const tools = Object.create(null);
    const allTools = [];
    for (const { name, jsName, description } of data.tools) {
      const fn = caller("call", name, false);
      if (!(jsName in tools)) {
        tools[jsName] = fn;
        allTools.push(Object.freeze({ name: jsName, description }));
      }
      if (!(name in tools)) tools[name] = fn;
    }
    Object.freeze(tools);
    Object.freeze(allTools);

    const comparable = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
    function guard(target, label, names, hint) {
      return new Proxy(target, {
        get(object, property, receiver) {
          if (
            typeof property !== "string" ||
            property in object ||
            property in Object.prototype ||
            property === "then" ||
            property === "toJSON"
          ) {
            return Reflect.get(object, property, receiver);
          }
          const wanted = comparable(property);
          const exact = names.filter((name) => comparable(name) === wanted);
          const close =
            exact.length > 0
              ? exact
              : names.filter(
                  (name) =>
                    wanted &&
                    (comparable(name).includes(wanted) ||
                      wanted.includes(comparable(name))),
                );
          let message = label + "." + property + " does not exist.";
          if (close.length > 0) {
            message +=
              " Did you mean " +
              close
                .slice(0, 5)
                .map((name) => label + "." + name)
                .join(", ") +
              "?";
          } else if (names.length <= 20) {
            message += " Available: " + names.join(", ") + ".";
          }
          if (hint) message += " " + hint;
          message +=
            ' Check for a member with "' + property + '" in ' + label + ".";
          throw new TypeErrorCtor(message);
        },
      });
    }

    const toolsProxy = guard(
      tools,
      "tools",
      allTools.map((tool) => tool.name),
      "ALL_TOOLS lists every tool; searchTools(query) finds tools by topic.",
    );

    const namespaces = new MapCtor();
    for (const { name, spread } of data.globals) {
      const fn = caller("global", name, spread);
      const dot = name.indexOf(".");
      if (dot === -1) {
        Object.defineProperty(globalThis, name, {
          value: fn,
          writable: false,
          configurable: false,
          enumerable: true,
        });
        continue;
      }
      const namespace = name.slice(0, dot);
      if (!namespaces.has(namespace)) {
        namespaces.set(namespace, Object.create(null));
      }
      namespaces.get(namespace)[name.slice(dot + 1)] = fn;
    }
    for (const [namespace, members] of namespaces) {
      Object.freeze(members);
      const value = guard(members, namespace, Object.keys(members));
      Object.defineProperty(globalThis, namespace, {
        value,
        writable: false,
        configurable: false,
        enumerable: true,
      });
    }

    const stored = new MapCtor(Object.entries(data.store));
    const writes = new MapCtor();
    let storedChars = 0;
    for (const [key, json] of stored) storedChars += key.length + json.length;

    const STORE_HINT =
      "store() is for small state such as IDs or summaries. Show images with image(), keep large data in variables, or write it to a file with a tool.";

    function checkKey(name, key) {
      if (typeof key !== "string") {
        throw new TypeErrorCtor(name + "() key must be a string");
      }
    }

    function store(key, value) {
      checkKey("store", key);
      const previous = stored.has(key)
        ? key.length + stored.get(key).length
        : 0;
      if (value === undefined) {
        stored.delete(key);
        storedChars -= previous;
        writes.set(key, undefined);
        return;
      }
      let json;
      try {
        json = stringify(value);
      } catch (error) {
        throw new TypeErrorCtor(
          "store(" +
            stringify(key) +
            ") value is not JSON-serializable: " +
            format(error),
        );
      }
      if (json === undefined) {
        throw new TypeErrorCtor(
          "store(" + stringify(key) + ") value is not JSON-serializable",
        );
      }
      if (json.length > ${MAX_STORE_VALUE_CHARS}) {
        throw new RangeErrorCtor(
          "store(" +
            stringify(key) +
            ") value has " +
            json.length +
            " characters of JSON, more than the limit of ${MAX_STORE_VALUE_CHARS}. " +
            STORE_HINT,
        );
      }
      const next = storedChars - previous + key.length + json.length;
      if (next > ${MAX_STORE_TOTAL_CHARS}) {
        throw new RangeErrorCtor(
          "store is full: stored values would exceed ${MAX_STORE_TOTAL_CHARS} characters of JSON. Delete keys with store(key, undefined). " +
            STORE_HINT,
        );
      }
      stored.set(key, json);
      storedChars = next;
      writes.set(key, json);
    }

    function load(key) {
      checkKey("load", key);
      const json = stored.get(key);
      return json === undefined ? undefined : parse(json);
    }

    function serializeWrites() {
      const entries = [];
      for (const [key, json] of writes) {
        entries.push(json === undefined ? [key] : [key, json]);
      }
      return stringify(entries);
    }

    let outputChars = 0;
    let outputItems = 0;

    function emitOutput(kind, payload, mimeType) {
      if (finished) return;
      outputChars += payload.length;
      outputItems++;
      if (
        outputChars > ${MAX_OUTPUT_CHARS} ||
        outputItems > ${MAX_OUTPUT_ITEMS}
      ) {
        const error = new RangeErrorCtor(
          "script output exceeded the limit of ${MAX_OUTPUT_CHARS} characters or ${MAX_OUTPUT_ITEMS} text(), image(), and console calls. " +
            "Print a summary instead, or write large data to a file with a tool.",
        );
        done(false, describeError(error));
        throw error;
      }
      if (kind === "image") {
        outgoing.push({
          type: "output",
          item: { type: "image", data: payload, mimeType },
        });
      } else if (kind === "console") {
        outgoing.push({
          type: "output",
          item: { type: "text", text: payload, console: true },
        });
      } else {
        outgoing.push({
          type: "output",
          item: { type: "text", text: payload },
        });
      }
    }

    function outputText(value) {
      if (
        value === undefined ||
        value === null ||
        (typeof value !== "object" && typeof value !== "function")
      ) {
        return String(value);
      }
      const json = stringify(value);
      return json === undefined ? String(value) : json;
    }

    function text(value) {
      let rendered;
      try {
        rendered = outputText(value);
      } catch (error) {
        throw new TypeErrorCtor(
          error instanceof ErrorCtor ? error.message : String(error),
        );
      }
      emitOutput("text", rendered);
    }

    function imageUrl(value) {
      if (typeof value === "string") return value;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
      }
      if (value.image_url !== undefined) {
        if (typeof value.image_url !== "string") {
          throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
        }
        return value.image_url;
      }
      if (typeof value.type !== "string") {
        throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
      }
      if (value.type !== "image") {
        throw new TypeErrorCtor(
          'image only accepts image blocks, got "' + value.type + '"',
        );
      }
      if (typeof value.data !== "string" || value.data === "") {
        throw new TypeErrorCtor("image expected image block data");
      }
      if (value.data.toLowerCase().startsWith("data:")) return value.data;
      return "data:;base64," + value.data;
    }

    const IMAGE_SIGNATURES = [
      ["image/png", /^iVBORw0KGg/],
      ["image/jpeg", /^[/]9j[/](?!9)/],
      ["image/gif", /^R0lGOD[dl]h/],
      ["image/webp", /^UklG.{8}RUJQ/],
    ];

    function image(value) {
      const url = imageUrl(value);
      if (url === "") {
        throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
      }
      const colon = url.indexOf(":");
      const scheme = colon === -1 ? "" : url.slice(0, colon).toLowerCase();
      if (scheme === "http" || scheme === "https") {
        throw new TypeErrorCtor(
          "remote image URLs are not supported in tool outputs. Pass a base64 data URI instead",
        );
      }
      const comma = url.indexOf(",");
      const header =
        comma === -1 ? [] : url.slice(colon + 1, comma).split(";");
      if (
        scheme !== "data" ||
        comma === -1 ||
        header.slice(1).every((part) => part.toLowerCase() !== "base64")
      ) {
        throw new TypeErrorCtor(
          "invalid image output. Pass a base64 data URI instead",
        );
      }
      const encoded = url.slice(comma + 1).replace(/\\s+/g, "");
      if (
        encoded.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
      ) {
        throw new TypeErrorCtor(
          "invalid image output. The image data is not valid base64 (truncated or corrupted?)",
        );
      }
      const head = encoded.slice(0, 16);
      const signature = IMAGE_SIGNATURES.find(([, pattern]) =>
        pattern.test(head),
      );
      if (!signature) {
        throw new TypeErrorCtor(
          "invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image",
        );
      }
      emitOutput("image", encoded, signature[0]);
    }

    function exit() {
      let writesJson;
      try {
        writesJson = serializeWrites();
      } catch (error) {
        done(false, describeError(error));
        throw EXIT;
      }
      done(true, undefined, writesJson);
      throw EXIT;
    }

    const scriptConsole = {};
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      scriptConsole[level] = (...args) => {
        emitOutput("console", args.map(format).join(" "));
      };
    }
    Object.freeze(scriptConsole);

    for (const [name, value] of [
      ["tools", toolsProxy],
      ["ALL_TOOLS", allTools],
      ["console", scriptConsole],
      ["text", text],
      ["image", image],
      ["exit", exit],
      ["store", store],
      ["load", load],
    ]) {
      Object.defineProperty(globalThis, name, {
        value,
        writable: false,
        configurable: false,
        enumerable: true,
      });
    }

    lockdownIntrinsics();

    if (clock) {
      outgoing.push({ type: "started", fingerprint: data.fingerprint });
    }

    function settle(id, ok, payload, propertiesJson) {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (!ok) {
        const error = new ErrorCtor(payload);
        if (propertiesJson !== undefined) {
          const properties = parse(propertiesJson);
          for (const key of Object.keys(properties)) {
            if (key === "name" || key === "message" || key === "stack") {
              continue;
            }
            Object.defineProperty(error, key, {
              value: properties[key],
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
        }
        entry.reject(error);
        return;
      }
      let value;
      try {
        value = payload === undefined ? undefined : parse(payload);
      } catch (error) {
        entry.reject(error);
        return;
      }
      entry.resolve(value);
    }

    const drainMicrotasks = () =>
      new Promise((resolve) => {
        hostSetTimeout(resolve, 0);
      });

    let scriptFn;
    try {
      const mod = await import("./script.js");
      scriptFn = mod.default;
    } catch (error) {
      done(false, describeError(error));
      await hostBridge.exchange(takeOutgoing());
      return;
    }

    let scriptPromise;
    try {
      scriptPromise = scriptFn();
    } catch (error) {
      done(false, describeError(error));
    }
    if (scriptPromise !== undefined) {
      promiseThen.call(
        scriptPromise,
        (value) => {
          let json;
          try {
            json = serialize(value);
          } catch (error) {
            done(false, describeError(error));
            return;
          }
          done(true, json, serializeWrites());
        },
        (error) => {
          done(false, describeError(error));
        },
      );
    }

    for (;;) {
      await drainMicrotasks();
      if (finished) {
        await hostBridge.exchange(takeOutgoing());
        return;
      }
      if (pending.size === 0) {
        done(
          false,
          stringify({
            name: "Error",
            message:
              "The script is waiting on a promise that can never settle: no tool call is pending, and timers do not exist here.",
          }),
        );
        await hostBridge.exchange(takeOutgoing());
        return;
      }
      if (clock) {
        outgoing.push({ type: "idle", seq: currentSeq, issued });
      }
      const reply = await hostBridge.exchange(takeOutgoing());
      if (!reply || reply.type === "stop") return;
      if (reply.type !== "result") {
        outgoing.push({
          type: "crash",
          message: "Unexpected reply from sandbox host",
        });
        await hostBridge.exchange(takeOutgoing());
        return;
      }
      if (clock) {
        if (
          reply.seq === undefined ||
          !Number.isInteger(reply.seq) ||
          reply.seq !== nextSeq
        ) {
          outgoing.push({
            type: "crash",
            message:
              "Result " +
              reply.id +
              " has sequence number " +
              String(reply.seq) +
              ", expected " +
              String(nextSeq),
          });
          await hostBridge.exchange(takeOutgoing());
          return;
        }
        if (reply.now !== undefined && Number.isFinite(reply.now)) {
          clock.now = Math.max(clock.now, reply.now);
        }
        currentSeq = reply.seq;
        nextSeq++;
      }
      settle(reply.id, reply.ok, reply.payload, reply.properties);
    }
  }
}
`;

const RUNNER_HASH = fnv1a(RUNNER_MODULE_SOURCE);

function classifyIsolateFailure(error: unknown): CodemodeError {
  const message = errorMessage(error);
  if (/exceeded cpu|cpu time|exceeded resource/iu.test(message)) {
    return {
      kind: "timeout",
      message: `Dynamic Worker exceeded CPU limit: ${message}`,
    };
  }
  return {
    kind: "sandbox",
    name: error instanceof Error ? error.name : undefined,
    message: `Dynamic Worker sandbox failed: ${message}`,
  };
}

function isSyntaxCompileFailure(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  const message = errorMessage(error);
  return /SyntaxError|Unexpected token|Unexpected end of input|script\.js/u.test(
    message,
  );
}

function dynamicWorkerLauncher(options: DynamicWorkerCodemodeSandboxOptions) {
  const compatibilityDate =
    options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE;
  const cpuMs = options.cpuMs ?? DEFAULT_CPU_MS;
  const subRequests = options.subRequests ?? DEFAULT_SUBREQUESTS;
  const fingerprint = `cf-dynamic-worker v${RUNNER_VERSION}, runner ${RUNNER_HASH}, compat ${compatibilityDate}, cpu ${cpuMs}, subrequests ${subRequests}`;

  return (data: VmStartData, events: VmEvents): VmChannel => {
    const bridge = new DynamicSandboxHostBridge({
      tools: data.tools,
      globals: data.globals,
      events,
      fence: options.fence,
    });

    // Each execution receives a fresh isolate with no outbound network and no
    // Worker bindings, preventing cross-run state leakage.
    const workerCode: WorkerLoaderWorkerCode = {
      compatibilityDate,
      compatibilityFlags: [],
      env: {},
      globalOutbound: null,
      limits: {
        cpuMs,
        subRequests,
      },
      mainModule: "runner.js",
      modules: {
        "runner.js": RUNNER_MODULE_SOURCE,
        // Keep the function header on line 1 so script stack frames preserve
        // line numbers; close on a new line so a trailing // comment is safe.
        "script.js": `export default async function () {${data.code}\n}\n`,
      },
    };

    const isolateData: IsolateStartData = {
      tools: data.tools,
      globals: data.globals,
      store: data.store,
      ...(data.deterministic ? { deterministic: data.deterministic } : {}),
      fingerprint,
    };

    const stub = options.loader.load(workerCode);
    const entrypoint = stub.getEntrypoint<DynamicSandboxEntrypoint>(undefined, {
      limits: { cpuMs, subRequests },
    });

    void Promise.resolve()
      .then(() => entrypoint.execute(isolateData, bridge))
      .then(
        () => {
          if (!bridge.isSettled && !bridge.isStopped) {
            events.failure({
              kind: "sandbox",
              message: "Dynamic Worker returned before the script settled",
            });
          }
        },
        (error: unknown) => {
          if (bridge.isStopped || bridge.isSettled) return;
          if (isSyntaxCompileFailure(error)) {
            if (data.deterministic && !bridge.hasStarted) {
              events.message({ type: "started", fingerprint });
            }
            events.message({
              type: "done",
              ok: false,
              error: JSON.stringify({
                name: "SyntaxError",
                message: errorMessage(error),
              }),
              ...(data.deterministic ? { during: { seq: 0, issued: 0 } } : {}),
            });
            return;
          }
          events.failure(classifyIsolateFailure(error));
        },
      );

    return {
      post: (message) => bridge.post(message),
      stop: async () => {
        bridge.stop();
      },
    };
  };
}

/**
 * Runs Code Mode scripts in fresh Cloudflare Dynamic Worker isolates via
 * `env.LOADER` (`globalOutbound: null`) while preserving `CodemodeSandboxBase`
 * and `pi-durable` deterministic replay semantics on the host DO.
 */
export class DynamicWorkerCodemodeSandbox extends CodemodeSandboxBase {
  constructor(options: DynamicWorkerCodemodeSandboxOptions) {
    super(options, dynamicWorkerLauncher(options));
  }
}

export function createDynamicWorkerCodemodeSandbox(
  options: DynamicWorkerCodemodeSandboxOptions,
): DynamicWorkerCodemodeSandbox {
  return new DynamicWorkerCodemodeSandbox(options);
}

export function createMemberReadSandbox(
  options: Omit<DynamicWorkerCodemodeSandboxOptions, "loader">,
) {
  if (!env.LOADER) throw new Error("Code Mode requires the Worker Loader.");
  return createDynamicWorkerCodemodeSandbox({ ...options, loader: env.LOADER });
}
