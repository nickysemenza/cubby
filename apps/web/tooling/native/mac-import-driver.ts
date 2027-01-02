import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pollUntil } from "../../src/lib/retry.ts";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { ensureMacPresentationHelper } from "./mac-presentation-helper";
import {
  macFixtureBundleID,
  macFixturePaths,
  type macFixtureSigningIdentity,
} from "./mac-fixture-identity";

const nodeSchema = z.object({
  index: z.number(),
  parentIndex: z.number().nullish(),
  type: z.string().nullish(),
  role: z.string().nullish(),
  label: z.string().nullish(),
  value: z.string().nullish(),
  identifier: z.string().nullish(),
  rect: z
    .object({
      x: z.number(),
      y: z.number(),
      width: z.number(),
      height: z.number(),
    })
    .nullish(),
  enabled: z.boolean().nullish(),
  bundleId: z.string().nullish(),
});
type Node = z.infer<typeof nodeSchema>;
const macAppIdentity = z.object({ bundleId: z.string(), pid: z.number() });
type MacAppIdentity = z.infer<typeof macAppIdentity>;
const role = (node: Node) =>
  (node.type ?? node.role ?? "")
    .replace(/^AX/, "")
    .replaceAll("-", "")
    .toLowerCase();

/** Native agent-device AX/CGEvent backend preserves the already-launched fixture process. */
export class MacImportDriver {
  private sequence = 0;
  private pid: number | undefined;
  private nodes: Node[] = [];
  private presentationBinary: string | undefined;
  readonly evidence: string[] = [];
  private readonly helper =
    process.env.AGENT_DEVICE_MACOS_HELPER_BIN ??
    path.join(
      homedir(),
      ".agent-device/macos-helper/current/agent-device-macos-helper",
    );

  constructor(
    readonly repoRoot: string,
    readonly artifacts: string,
    readonly appPath: string,
    readonly signal: AbortSignal,
  ) {}

  private get presentationHelper(): string {
    if (!this.presentationBinary)
      throw new Error("Presentation helper is not prepared");
    return this.presentationBinary;
  }

  private presentationAction(
    action: "press" | "scroll" | "scrollRight",
    containerID: string,
    value: string,
  ): boolean {
    this.guardForeground();
    try {
      execFileSync(
        this.presentationHelper,
        [
          action,
          String(this.pid),
          this.appPath,
          containerID,
          value,
          macFixtureBundleID,
        ],
        { timeout: 10000 },
      );
      return true;
    } catch (error) {
      if (
        action === "press" &&
        z.object({ status: z.literal(2) }).safeParse(error).success
      )
        return false;
      throw error;
    }
  }

  async prepareBackend(
    identity: ReturnType<typeof macFixtureSigningIdentity>,
  ): Promise<string> {
    const presentationSource = path.join(
      this.repoRoot,
      "apps/web/tooling/native/mac-presentation-ax.swift",
    );
    const prepared = ensureMacPresentationHelper(
      presentationSource,
      path.join(macFixturePaths().root, "PresentationHelper"),
      identity,
    );
    this.presentationBinary = prepared.binary;
    const presentationBuild = path.join(
      this.artifacts,
      "presentation-helper-build.json",
    );
    writeFileSync(
      presentationBuild,
      JSON.stringify({
        sourceSHA256: prepared.sourceSHA256,
        binarySHA256: prepared.binarySHA256,
        reused: prepared.reused,
      }),
    );
    this.evidence.push(presentationBuild);
    if (!process.env.AGENT_DEVICE_MACOS_HELPER_BIN) {
      const entry = import.meta.resolve("agent-device");
      // The pinned SDK owns its Swift-source fingerprint and helper build/cache.
      // This metadata-only call avoids opening or relaunching an app session.
      // Bundling changes the export key between SDK revisions.
      const module = await import(new URL("helper.js", entry).href);
      const resolver = z.object({
        resolveFrontmostMacOsApp: z
          .instanceof(Function)
          .transform(
            (resolve) => async (): Promise<MacAppIdentity> =>
              macAppIdentity.parse(await resolve(process.env)),
          ),
      });
      const helper = Object.values(module)
        .map((value) => resolver.safeParse(value))
        .find((result) => result.success);
      if (!helper)
        throw new Error("The agent-device SDK has no Mac app resolver");
      await helper.data.resolveFrontmostMacOsApp();
    }
    return createHash("sha256").update(readFileSync(this.helper)).digest("hex");
  }

  private invoke<T>(
    args: string[],
    schema: ParseableSchema<T>,
    attempt = 0,
  ): T {
    let output: string;
    let subprocessFailure: unknown;
    try {
      output = execFileSync(this.helper, args, {
        encoding: "utf8",
        // A full SwiftUI table and its popover can take over ten seconds
        // to enumerate under load. Keep the shorter input deadline.
        timeout: args[0] === "snapshot" ? 30000 : 10000,
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (error) {
      const failure = z.object({ stdout: z.string().min(1) }).safeParse(error);
      if (!failure.success) throw error;
      output = failure.data.stdout;
      subprocessFailure = error;
    }
    const toSubprocessError = (failure: unknown): Error =>
      failure instanceof Error
        ? failure
        : new Error("Native Mac helper subprocess failed", { cause: failure });
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(output);
    } catch (parseError) {
      if (subprocessFailure) throw toSubprocessError(subprocessFailure);
      throw parseError;
    }
    const parsedEnvelope = z
      .object({
        ok: z.boolean(),
        data: z.unknown().optional(),
        error: z.unknown().optional(),
      })
      .safeParse(parsedJson);
    if (!parsedEnvelope.success) {
      if (subprocessFailure) throw toSubprocessError(subprocessFailure);
      throw parsedEnvelope.error;
    }
    const envelope = parsedEnvelope.data;
    if (!envelope.ok) {
      const diagnostic =
        JSON.stringify(envelope.error) ?? "missing helper error";
      // SwiftUI editor transitions can briefly expose infinite AX bounds.
      // Retry observations only; no input is sent without a valid owned tree.
      if (
        args[0] === "snapshot" &&
        attempt < 3 &&
        diagnostic.includes("EncodingError.invalidValue: inf (Double)")
      ) {
        execFileSync("osascript", ["-e", "delay 0.1"], { timeout: 1000 });
        return this.invoke(args, schema, attempt + 1);
      }
      throw new Error(`Native Mac helper ${args[0]} failed: ${diagnostic}`);
    }
    if (subprocessFailure) {
      throw toSubprocessError(subprocessFailure);
    }
    return schema.parse(envelope.data);
  }

  // Re-activating an already-owned foreground app can disrupt its menu or key window.
  private guardForeground(attempt = 0): void {
    this.signal.throwIfAborted();
    if (!this.pid) throw new Error("No verified fixture PID");
    let activationOutput: string;
    try {
      activationOutput = execFileSync(
        "osascript",
        [
          "-l",
          "JavaScript",
          "-e",
          'ObjC.import("AppKit"); function run(argv) { const expectedPID=Number(argv[0]); const app=$.NSRunningApplication.runningApplicationWithProcessIdentifier(expectedPID); if (!app || app.isTerminated || ObjC.unwrap(app.bundleIdentifier)!==argv[1]) throw Error("Owned fixture PID/bundle is not running"); const alreadyFront=$.NSWorkspace.sharedWorkspace.frontmostApplication; const accepted=Number(alreadyFront.processIdentifier)===expectedPID || app.activateWithOptions(3); const deadline=Date.now()+3000; let front; do { front=$.NSWorkspace.sharedWorkspace.frontmostApplication; if (Number(front.processIdentifier)===expectedPID && ObjC.unwrap(front.bundleIdentifier)===argv[1]) break; $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05)); } while(Date.now()<deadline); return JSON.stringify({accepted:Boolean(accepted),bundleId:ObjC.unwrap(front.bundleIdentifier)||"",pid:Number(front.processIdentifier),appName:ObjC.unwrap(front.localizedName)||""}); }',
          String(this.pid),
          macFixtureBundleID,
        ],
        { encoding: "utf8", timeout: 10000 },
      );
    } catch (error) {
      const lookup = z
        .object({ status: z.literal(1), stderr: z.string() })
        .safeParse(error);
      // Failure evidence can observe the same PID after a transient AppKit lookup miss.
      if (
        attempt < 2 &&
        lookup.success &&
        lookup.data.stderr.includes(
          "Owned fixture PID/bundle is not running (-2700)",
        )
      ) {
        execFileSync("osascript", ["-e", "delay 0.1"], { timeout: 1000 });
        return this.guardForeground(attempt + 1);
      }
      throw error;
    }
    const activation = z
      .object({
        accepted: z.boolean(),
        bundleId: z.string(),
        pid: z.number(),
        appName: z.string(),
      })
      .parse(JSON.parse(activationOutput));
    if (
      !activation.accepted ||
      activation.pid !== this.pid ||
      activation.bundleId !== macFixtureBundleID
    ) {
      if (attempt < 2) return this.guardForeground(attempt + 1);
      throw new Error(
        `Owned fixture AppKit activation did not reach verified PID; observed ${activation.appName} (${activation.bundleId}) PID ${activation.pid}`,
      );
    }
    const front = this.invoke(["app", "frontmost"], macAppIdentity);
    if (front.bundleId !== macFixtureBundleID || front.pid !== this.pid) {
      if (attempt < 2) return this.guardForeground(attempt + 1);
      throw new Error(
        `Owned fixture is not the foreground process; observed ${front.bundleId} PID ${front.pid}; refusing native input`,
      );
    }
  }

  private observe(): string {
    this.guardForeground();
    const data = this.invoke(
      ["snapshot", "--surface", "frontmost-app"],
      z.object({ nodes: z.array(nodeSchema) }),
    );
    // A newly launched SwiftUI window can publish its AX tree after activation.
    // Empty snapshots are readiness observations; foreign nodes still fail closed.
    if (
      data.nodes.some(
        (node) => node.bundleId && node.bundleId !== macFixtureBundleID,
      )
    ) {
      this.record(
        ["snapshot-ownership"],
        1,
        JSON.stringify({
          nodeCount: data.nodes.length,
          expectedBundle: macFixtureBundleID,
          observedBundles: [
            ...new Set(data.nodes.map((node) => node.bundleId).filter(Boolean)),
          ],
        }),
      );
      throw new Error(
        "Native AX snapshot did not belong exclusively to the owned fixture",
      );
    }
    this.nodes = data.nodes;
    if (
      data.nodes.some(
        (node) =>
          role(node) === "popover" ||
          node.identifier === "browse.product.table",
      )
    ) {
      // The primary snapshot can take seconds, during which focus can change.
      this.guardForeground();
      const supplemental = z
        .array(nodeSchema)
        .parse(
          JSON.parse(
            execFileSync(
              this.presentationHelper,
              [
                "snapshot",
                String(this.pid),
                this.appPath,
                "*",
                "*",
                macFixtureBundleID,
              ],
              { timeout: 30000, encoding: "utf8" },
            ),
          ),
        );
      const key = (node: Node) =>
        JSON.stringify([role(node), node.identifier, node.rect]);
      const existing = new Set(this.nodes.map(key));
      let index = Math.max(-1, ...this.nodes.map((node) => node.index)) + 1;
      for (const node of supplemental) {
        if (node.bundleId !== macFixtureBundleID)
          throw new Error("Supplemental AX snapshot ownership mismatch");
        if (!existing.has(key(node))) {
          this.nodes.push({ ...node, index: index++ });
          existing.add(key(node));
        }
      }
    }
    return this.nodes
      .map((node) => {
        const text = node.label ?? node.value ?? "";
        return `[${role(node)}] ${JSON.stringify(text)}${node.identifier ? ` id=${node.identifier}` : ""}${node.enabled === false ? " [disabled]" : ""}`;
      })
      .join("\n");
  }

  private matching(selector: string): Node[] {
    const parts = [...selector.matchAll(/(\w+)=(?:"([^"]*)"|(\S+))/g)];
    if (!parts.length)
      throw new Error(`Unsupported native selector: ${selector}`);
    return this.nodes.filter((node) =>
      parts.every((part) => {
        const key = part[1],
          value = part[2] ?? part[3];
        switch (key) {
          case "within":
            return (
              this.ancestor(node, (entry) => entry.identifier === value) != null
            );
          case "id":
            return (node.identifier ?? "") === value;
          case "text":
          case "label":
            return node.label === value || node.value === value;
          case "contains":
            return Boolean(
              (node.label ?? node.value ?? "").includes(value ?? ""),
            );
          case "role":
            return role(node) === value;
          default:
            throw new Error(`Unsupported native selector key: ${key}`);
        }
      }),
    );
  }

  private ancestor(
    node: Node,
    matches: (entry: Node) => boolean,
  ): Node | undefined {
    let current: Node | undefined = node;
    for (let depth = 0; current && depth < 32; depth++) {
      if (matches(current)) return current;
      const parentIndex: Node["parentIndex"] = current.parentIndex;
      current =
        parentIndex == null
          ? undefined
          : this.nodes.find((entry) => entry.index === parentIndex);
    }
    return undefined;
  }

  private press(selector: string, containerID?: string): string {
    // The next wait or click observes the result. An extra full AX read
    // here can consume the entire lifetime of a transient popover.
    const before = this.observe();
    const container = containerID
      ? this.matching(`id=${containerID}`)[0]?.rect
      : null;
    if (containerID && !container)
      throw new Error(`Native click container is absent: ${containerID}`);
    const matches = this.matching(selector).filter(
      (node) =>
        !["statictext", "text", "group", "application", "window"].includes(
          role(node),
        ) &&
        node.enabled !== false &&
        node.rect &&
        node.rect.width > 0 &&
        node.rect.height > 0 &&
        (!container ||
          (node.rect.x >= container.x &&
            node.rect.y >= container.y &&
            node.rect.x + node.rect.width <= container.x + container.width &&
            node.rect.y + node.rect.height <= container.y + container.height)),
    );
    const node = matches[0];
    if (matches.length !== 1 || !node?.rect)
      throw new Error(
        `Expected one finite actionable native target: ${selector} (${matches.length})`,
      );
    const buttonScope =
      containerID ??
      this.ancestor(
        node,
        (entry) =>
          ["window", "popover"].includes(role(entry)) && !!entry.identifier,
      )?.identifier;
    if (
      buttonScope &&
      (role(node) === "button" || role(node) === "popupbutton") &&
      node.identifier &&
      this.presentationAction("press", buttonScope, node.identifier)
    ) {
      return before;
    }
    this.guardForeground();
    const x = node.rect.x + node.rect.width / 2,
      y = node.rect.y + node.rect.height / 2;
    if (!Number.isFinite(x) || !Number.isFinite(y))
      throw new Error("Native target has invalid bounds");
    const readHit = () =>
      this.invoke(
        [
          "read",
          "--x",
          String(x),
          "--y",
          String(y),
          "--bundle-id",
          macFixtureBundleID,
        ],
        z.object({ text: z.string() }),
      );
    const deadline = Date.now() + 3000;
    let hit: { text: string };
    while (true) {
      try {
        hit = readHit();
        break;
      } catch (error) {
        if (Date.now() >= deadline) {
          this.record(
            ["owned-point-failure", selector],
            1,
            JSON.stringify({
              x,
              y,
              target: node.rect,
              windows: this.nodes
                .filter((entry) => role(entry) === "window")
                .map((entry) => ({ id: entry.identifier, rect: entry.rect })),
              ownedPID: this.pid,
            }),
          );
          throw error;
        }
        this.guardForeground();
      }
    }
    this.record(
      ["owned-point", selector],
      0,
      JSON.stringify({ x, y, text: hit.text, ownedPID: this.pid }),
    );
    this.invoke(
      [
        "press",
        "--x",
        String(x),
        "--y",
        String(y),
        "--bundle-id",
        macFixtureBundleID,
      ],
      z.object({}).passthrough(),
    );
    return before;
  }

  private observeAction(args: string[], action: () => string): string {
    const started = Date.now();
    let output: string;
    try {
      output = action();
    } catch (error) {
      this.record(args, 1, String(error), started);
      throw error;
    }
    this.record(args, 0, output, started);
    return output;
  }

  private record(
    args: string[],
    status: number,
    output: string,
    started = Date.now(),
  ): void {
    const file = path.join(
      this.artifacts,
      `${String(++this.sequence).padStart(3, "0")}-${args[0]}.txt`,
    );
    writeFileSync(file, output);
    this.evidence.push(file);
    appendFileSync(
      path.join(this.artifacts, "actions.jsonl"),
      JSON.stringify({
        args,
        status,
        durationMs: Date.now() - started,
        backend: "agent-device-native-macos",
        ownedPID: this.pid,
      }) + "\n",
    );
  }

  open(expectedPID: number): void {
    if (!Number.isInteger(expectedPID) || expectedPID <= 0)
      throw new Error("Native driver requires a verified fixture PID");
    this.pid = expectedPID;
    this.snapshot();
  }

  snapshot(): string {
    return this.observeAction(["snapshot"], () => this.observe());
  }

  click(selector: string, containerID?: string): void {
    this.observeAction(
      ["click", selector, ...(containerID ? [containerID] : [])],
      () => this.press(selector, containerID),
    );
  }

  async wait(
    expected: string | readonly [string, ...string[]],
    present = true,
  ): Promise<void> {
    const selectors = typeof expected === "string" ? [expected] : expected;
    const started = Date.now();
    const args = [present ? "wait" : "wait-absent", ...selectors];
    let output = "";
    try {
      await pollUntil(
        () => {
          output = this.observe();
          return selectors.every(
            (selector) => this.matching(selector).length > 0 === present,
          )
            ? true
            : undefined;
        },
        { label: args.join(" "), timeoutMs: 30000 },
      );
    } catch (error) {
      this.record(args, 1, output, started);
      throw error;
    }
    this.record(args, 0, output, started);
  }

  async scrollTo(
    expected: string | readonly [string, ...string[]],
    containerID: string,
    direction: "up" | "down" | "right" = "down",
  ): Promise<void> {
    const selectors = typeof expected === "string" ? [expected] : expected;
    const started = Date.now();
    let output = "";
    let step = direction === "right" ? 0.09 : direction === "up" ? -0.26 : 0.26;
    let scrolls = 0;
    while (true) {
      output = this.observe();
      const container = this.matching(`id=${containerID}`)[0]?.rect;
      const windows = this.nodes
        .filter((node) => ["window", "popover"].includes(role(node)))
        .flatMap((node) => (node.rect ? [node.rect] : []));
      if (
        container &&
        selectors.every((selector) =>
          this.matching(selector).some((node) => {
            const rect = node.rect;
            return windows.some(
              (window) =>
                rect &&
                rect.width > 0 &&
                rect.height > 0 &&
                rect.x >= Math.max(container.x, window.x) &&
                rect.y >= Math.max(container.y, window.y) &&
                rect.x + rect.width <=
                  Math.min(
                    container.x + container.width,
                    window.x + window.width,
                  ) &&
                rect.y + rect.height <=
                  Math.min(
                    container.y + container.height,
                    window.y + window.height,
                  ),
            );
          }),
        )
      ) {
        this.record(["visible", ...selectors, containerID], 0, output, started);
        return;
      }
      // A Mac under load can spend several seconds taking one snapshot.
      // Bound scrolls as well as time, and observe each result before failing.
      if (
        scrolls >= 12 ||
        (Date.now() - started >= 30000 && (!container || scrolls >= 5))
      )
        break;
      if (container) {
        const first = this.matching(selectors[0])[0]?.rect;
        if (direction !== "right" && first && first.height > 0) {
          // A long outline may move by more than a viewport. Reverse and
          // halve the step if the requested row crossed the visible area.
          const above = first.y < container.y;
          if (above !== step < 0) step *= -0.5;
        }
        this.presentationAction(
          direction === "right" ? "scrollRight" : "scroll",
          direction === "right" ? "browse.product.table" : containerID,
          String(step),
        );
        scrolls++;
      }
      await setTimeout(250);
    }
    this.record(["visible", ...selectors, containerID], 1, output, started);
    throw new Error(
      `Native element did not become visible: ${selectors.join(", ")} in ${containerID}`,
    );
  }
  screenshot(name: string): void {
    this.guardForeground();
    const script =
      'ObjC.import("CoreGraphics"); function run(argv) { const pid=Number(argv[0]); const windows=ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0))); const own=windows.filter(w => Number(w.kCGWindowOwnerPID)===pid && Number(w.kCGWindowLayer)===0); own.sort((a,b)=>b.kCGWindowBounds.Width*b.kCGWindowBounds.Height-a.kCGWindowBounds.Width*a.kCGWindowBounds.Height); if (!own.length) throw Error("No owned fixture window"); return String(own[0].kCGWindowNumber); }';
    const windowID = execFileSync(
      "osascript",
      ["-l", "JavaScript", "-e", script, String(this.pid)],
      { encoding: "utf8", timeout: 10000 },
    ).trim();
    if (!/^\d+$/.test(windowID))
      throw new Error("Invalid owned fixture window identity");
    const file = path.join(this.artifacts, `${name}.png`);
    execFileSync("screencapture", ["-x", "-o", "-l", windowID, file], {
      timeout: 10000,
    });
    this.evidence.push(file);
    this.record(
      ["screenshot", name],
      0,
      JSON.stringify({ ownedPID: this.pid, windowID }),
    );
  }
  openEntity(code: string): void {
    if (!/^[A-Z]+-[A-Z0-9]+$/.test(code))
      throw new Error("Invalid fixture entity deep link");
    this.guardForeground();
    const before = execFileSync(
      "ps",
      ["-p", String(this.pid), "-o", "command="],
      { encoding: "utf8" },
    );
    if (
      !before.startsWith(`${this.appPath}/Contents/MacOS/Cubby `) ||
      !before.includes("--cubby-e2e-server http://127.0.0.1:")
    )
      throw new Error(
        "Fixture deep link requires preserved app launch arguments",
      );
    execFileSync("open", ["-a", this.appPath, `cubby://entity/${code}`], {
      timeout: 10000,
    });
    this.guardForeground();
    const after = execFileSync(
      "ps",
      ["-p", String(this.pid), "-o", "command="],
      { encoding: "utf8" },
    );
    if (before !== after)
      throw new Error(
        "Fixture deep link changed the owned app process arguments",
      );
    this.record(["production-deep-link", code], 0, this.observe());
  }
}
