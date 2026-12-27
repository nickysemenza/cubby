import {
  browserPageReference,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import type { withTestDb } from "tooling/test/test-setup";
import { vi } from "vite-plus/test";

import { runMcpClient } from "~/domains/purchase-agent/server/service/cubby-mcp";
import { runServicesFor } from "~/domains/purchase-import/server/operations/agent-services";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { withCfEnv } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { run } from "~/server/db/schema";

import { startSavedPageRun } from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import {
  HOST,
  type Household,
  itemizePurchaseFixture,
  pageText,
} from "./itemize-purchase.fixtures";

/** Every store, member, order and amount here is synthetic. */
export function savedPageFixture(ctx: ReturnType<typeof withTestDb>) {
  const base = itemizePurchaseFixture(ctx);
  const { q } = base;
  /** One such message starts one coordinator, and so its model calls. */
  const queued = vi.fn();
  const send = async (message: { kind?: string }) => {
    if (message.kind === "run_step") queued(message);
  };
  const env = () =>
    fromPartial<Env>({
      HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
      BACKGROUND_QUEUE: fromPartial<Env["BACKGROUND_QUEUE"]>({ send }),
    });
  const inEnv = <T>(work: () => Promise<T>) => withCfEnv(env(), work);

  const orderPage = (
    over: Partial<BrowserCommandObservation> = {},
  ): BrowserCommandObservation => {
    const url = over.finalUrl ?? `https://${HOST}/orders/TEST-1001`;
    return {
      url,
      finalUrl: url,
      origin: new URL(url).origin,
      title: "Order details",
      kind: "order",
      headings: ["Order details"],
      text: pageText(),
      tables: [],
      identifiers: {},
      links: [],
      images: [],
      challenge: { detected: false },
      truncated: false,
      observedAt: new Date().toISOString(),
      ...over,
    };
  };
  const billingPage = (...days: string[]) =>
    orderPage({
      finalUrl: `https://${HOST}/billing`,
      title: "Billing",
      kind: "page",
      headings: ["Signed in as someone"],
      text: "Signed in as someone",
      tables: [
        { rows: [["Setting", "Value"]] },
        {
          rows: [
            ["Date", "Description", "Amount", "Status", "Payment Method"],
            ...days.map((day) => [
              day,
              "Kiln Watch Plan",
              "$20.00",
              "Paid",
              "Visa 4242 (4/2030)",
            ]),
          ],
        },
      ],
    });

  async function grantOf({ party }: Household): Promise<ActiveGrant> {
    const [row] = await q()
      .select()
      .from(browserCompanionGrant)
      .where(eq(browserCompanionGrant.ledgerPartyId, party.id));
    return {
      grantId: row!.id,
      member: { userId: ctx.actor.userId, ledgerPartyId: party.id },
      memberName: party.name,
      deviceLabel: "Chrome",
    };
  }
  const save = (
    grant: ActiveGrant,
    input: Partial<Parameters<typeof startSavedPageRun>[2]> = {},
  ) =>
    inEnv(() =>
      startSavedPageRun(ctx.db, grant, {
        page: "order",
        authority: "passive",
        fingerprint: "a".repeat(64),
        observation: orderPage(),
        purchaseShortcodes: [],
        ...input,
      }),
    );

  const runRow = async (runId: string) => {
    const [row] = await q()
      .select()
      .from(run)
      .where(eq(run.id, parseEntityId("run", runId)));
    return row!;
  };
  const pages = (runId: string) =>
    q()
      .select()
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, parseEntityId("run", runId)));

  /** The Run's agent, through the same private MCP calls Pi makes. */
  async function agentOf(runId: string) {
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const { dispatchEventId, shortcode } = await runRow(runId);
    const [seed] = await pages(runId);
    const host = runServicesFor(
      env(),
      { waitUntil: (work: Promise<unknown>) => void work.catch(() => {}) },
      parseEntityId("run", runId),
    );
    const invoke = runMcpClient(
      () => host,
      () => "synthetic-model",
      "purchase_repair",
    );
    let calls = 0;
    const call = async (
      tool: "run" | "run_read",
      action: string,
      input: Record<string, unknown>,
      generation = dispatchEventId!,
    ) => {
      try {
        const result = await invoke(tool, {
          action,
          input: input as never,
          _runExecution: {
            runId,
            generation,
            operationId: `${action}:${++calls}`,
          },
        });
        return result.isError
          ? { refused: result._meta?.["cubby/error"]?.message ?? "error" }
          : { value: result.structuredContent };
      } catch (error) {
        return { refused: String(error) };
      }
    };
    return {
      host,
      call,
      generation: dispatchEventId!,
      shortcode: parseShortcodeFor("run", shortcode),
      pageRef: await browserPageReference(seed!.id),
      seed: seed!,
    };
  }

  return {
    ...base,
    queued,
    inEnv,
    orderPage,
    billingPage,
    grantOf,
    save,
    runRow,
    pages,
    agentOf,
  };
}
