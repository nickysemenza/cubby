import {
  INVESTIGATION_MAIL_ACQUIRE,
  INVESTIGATION_MAIL_SEARCH,
  PURCHASE_REPAIR_READ_ACTIONS,
  PURCHASE_REPAIR_WRITES,
} from "@cubby/schemas/import-run-agent";
import {
  CUBBY_MCP_MUTATION_ACTIONS,
  CUBBY_MCP_SCRIPT_READS,
} from "@cubby/schemas/mcp-tools";
import { repairReceiptRequest } from "@cubby/schemas/purchase-agent-services";
import { runPurpose } from "@cubby/schemas/run-fields";
import { shipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { describe, expect, it } from "vite-plus/test";

import { requiresMemberSession } from "~/contracts/mcp-member-controls";
import { workflowForRun } from "~/domains/purchase-agent/server/service/import-run-workflows";
import { scriptActionDisposition } from "~/domains/purchase-agent/server/service/tool-protocol";
import {
  runHasCapability,
  runPurposePolicy,
} from "~/domains/run/server/repo/purpose-policy-rules";

import { purchaseAgentToolCatalog } from "./agent-tool-catalog";
import { compileAgentToolCatalog } from "./agent-tool-catalog.compile";
import { purchaseRepairWriteBinding } from "./agent-tool-catalog.scope";
import { MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS } from "./tool-bindings";
import { compiledMcpTools } from "./tools/tool-registration";

describe("agent tool catalog", () => {
  const compiled = compileAgentToolCatalog();

  it("admits exactly the local query actions to Code Mode", () => {
    const reads = Object.entries(MCP_TOOL_BINDINGS).flatMap(([name, binding]) =>
      Object.entries(binding.actions).flatMap(([action, entry]) =>
        entry.kind === "query" && !entry.spec.openWorld
          ? [name + "." + action]
          : [],
      ),
    );
    const writes = new Set<string>(CUBBY_MCP_MUTATION_ACTIONS);
    expect(reads.filter((name) => writes.has(name))).toEqual([]);
    expect([...CUBBY_MCP_SCRIPT_READS].sort()).toEqual(reads.sort());
  });

  it("offers only reachable actions in both calls and describe, without changing member tools", () => {
    expect(purchaseAgentToolCatalog()).toEqual(compiled.tools);
    const actions = (
      name: string,
      purpose?: "mail_import" | "photo_inventory",
    ) => {
      const tool = purchaseAgentToolCatalog(purpose).find(
        (t) => t.name === name,
      )!;
      const properties = tool.inputSchema.properties as {
        action: { enum: string[] };
        input: { properties: { actions: { items: { enum: string[] } } } };
      };
      const offered = properties.input.properties.actions.items.enum;
      expect(properties.action.enum).toEqual([...offered, "describe"]);
      return [...offered].sort();
    };
    expect(actions("purchase_import")).toContain("mail_search");
    expect(actions("purchase_import", "mail_import")).toEqual([
      "commit",
      "mail_resolve",
      "prepare",
    ]);
    const description = purchaseAgentToolCatalog("mail_import").find(
      (tool) => tool.name === "purchase_import",
    )!.description;
    expect(description).toContain("extractionRevision");
    expect(description).not.toContain("Requires: _runExecution");
    expect(actions("shipments", "mail_import")).toEqual(["record"]);
    expect(actions("run", "photo_inventory")).toEqual([
      "command",
      "propose_groups",
    ]);
    expect(actions("run", "mail_import")).toEqual(["command"]);
    expect(actions("finance_read")).toContain("duplicate_fold_receipt");
    for (const purpose of ["mail_import", "photo_inventory"] as const) {
      expect(actions("finance_read", purpose)).not.toContain(
        "duplicate_fold_receipt",
      );
      expect(actions("run_read", purpose)).not.toContain("repair_context");
      expect(actions("run_read", purpose)).not.toContain("browser_page");
      for (const tool of purchaseAgentToolCatalog(purpose)) {
        expect(tool.description).not.toMatch(
          /^- (mail_search|classify_mail|commit_group|repair_image|repair_products|repair_shop|repair_receipt|repair_context|browser_page):/m,
        );
      }
    }
  });

  it("names every write and read a repair Run is offered", () => {
    const { instructions } = workflowForRun("purchase_repair", "RUN-TEST");
    for (const name of [
      ...PURCHASE_REPAIR_WRITES,
      ...PURCHASE_REPAIR_READ_ACTIONS,
      "mcp__cubby__run",
      "mcp__cubby__run_read",
      "inspect_target_purchase",
      "browser_reread",
      "ask_member",
      "propose_purchase_repair",
    ])
      expect(instructions).toContain(`\`${name}\``);
  });

  it("offers focused Gmail search only to the investigation and acquisition only in repair mode", () => {
    const describe = (mode?: "investigate" | "repair") =>
      purchaseAgentToolCatalog("purchase_repair", mode)
        .map(({ description }) => description)
        .join("\n");

    expect(describe()).not.toContain("investigation_mail_search");
    expect(describe("investigate")).toContain("investigation_mail_search");
    expect(describe("investigate")).not.toContain("investigation_mail_acquire");
    expect(describe("repair")).toContain("investigation_mail_acquire");
    expect(describe("repair")).not.toContain("statusOnly");
    for (const [tool, action] of [
      ["mcp__cubby__run_read", INVESTIGATION_MAIL_SEARCH],
      ["mcp__cubby__run", INVESTIGATION_MAIL_ACQUIRE],
    ] as const)
      expect(scriptActionDisposition(tool, action, "purchase_repair")).toBe(
        "refused",
      );
  });

  it("keeps the receipt wake input on transport and marks acquisition as external", () => {
    const binding = MCP_TOOL_BINDINGS.run;
    const discovery = purchaseRepairWriteBinding(binding);
    const investigation = purchaseRepairWriteBinding(binding, "investigation");
    const transport = purchaseRepairWriteBinding(binding, "transport");
    expect(discovery.openWorld).toBe(false);
    expect(discovery.actions[INVESTIGATION_MAIL_ACQUIRE]).toBeUndefined();
    for (const bound of [investigation, transport]) {
      expect(bound.openWorld).toBe(true);
      expect(bound.actions[INVESTIGATION_MAIL_ACQUIRE]?.spec.openWorld).toBe(
        true,
      );
    }
    const acquireSchema = (run: typeof binding) =>
      compiledMcpTools({ run }, MCP_TOOL_DECLARATIONS)[0]?.actionInputJson(
        INVESTIGATION_MAIL_ACQUIRE,
      );
    expect(acquireSchema(investigation)?.properties).not.toHaveProperty(
      "statusOnly",
    );
    expect(acquireSchema(transport)?.properties).toHaveProperty("statusOnly");
  });

  it("requires verified covers only in private repair", () => {
    const { instructions } = workflowForRun("purchase_repair", "RUN-TEST");
    expect(instructions).not.toContain("verify_staged_image");
    // What Pi saves itself is not offered as a proposal beside it.
    expect(instructions).not.toMatch(
      /link_expense_product|createProduct|update_purchase_metadata/,
    );
    expect(
      workflowForRun("purchase_repair", "RUN-TEST", {
        publicProductResearch: true,
      }).instructions,
    ).not.toMatch(/verify_staged_image|attach_product_cover/);
  });

  const repairGuide = (options: Parameters<typeof workflowForRun>[2]) =>
    workflowForRun("purchase_repair", "RUN-TEST", {
      readCode: true,
      ...options,
    }).instructions.replaceAll(/\s+/gu, " ");

  it("limits saved-page guidance to evidence already in the Run", () => {
    const saved = repairGuide({ savedPage: true });
    for (const action of [
      "itemize_purchase",
      "fill_from_billing",
      "propose_purchase_repair",
    ])
      expect(saved).toContain(action);
    expect(saved).not.toMatch(
      /browser_read|browser_reread|ask_member|codemode|save_order_page|link_products/u,
    );
  });

  it("has an unattended search read the whole history within its limit", () => {
    const guide = repairGuide({ unattended: true });
    expect(guide).not.toMatch(/ask_member|fill_from_billing|refresh_all/u);
    expect(guide).toContain(
      "until it links to no further page or you have read 5",
    );
  });

  it("keeps hosted instructions consistent with member-only actions", () => {
    const mail = workflowForRun("mail_import", "RUN-TEST").instructions;
    expect(mail).not.toContain("mail_search");
    expect(mail).toContain("known.siblings[].mailRead");
    const packet = mail
      .split("Here is one packet")[1]
      ?.split("```json")[1]
      ?.split("```")[0];
    expect(
      shipmentEvidence.parse(JSON.parse(packet ?? "null")).observations,
    ).toMatchObject([
      { kind: "in_transit", timeBasis: "stated_event" },
      {
        kind: "delivered",
        timeBasis: "estimate",
        time: { kind: "date", value: "2026-01-15" },
        estimateBounds: { from: "2026-01-15", until: "2026-01-15" },
      },
    ]);
    expect(mail).toContain("retained attachments");
    // Every outcome and refusal a mail Run has to settle itself.
    for (const name of [
      "linked",
      "shipment",
      "financial",
      "unresolved",
      "dismissed_non_actionable",
      "missing_evidence",
      "source_held",
      "identity_ambiguity",
      "member_decision",
      "invalid_extraction",
      "purchase_link",
      "purchaser",
      "unpriced_itemization",
      "open_total",
      "MAIL_SOURCE_HELD_BY_RUN",
      "PURCHASER_EVIDENCE_REQUIRED",
    ])
      expect(mail).toMatch(new RegExp(`[\`"]${name}[\`"]`));
    expect(mail).not.toContain("escalate_import_work");
    expect(
      workflowForRun("mail_import", "RUN-TEST", { escalation: true })
        .instructions,
    ).toContain("escalate_import_work");
    const photo = workflowForRun("photo_inventory", "RUN-TEST").instructions;
    expect(photo).toContain("run.propose_groups");
    expect(photo).toContain("RUN-TEST");
    expect(photo).not.toContain("commit_group");
  });

  it("keeps a PDF read on the linked receipt and separate from body paging", () => {
    const pdfChecksum = "a".repeat(64);
    const input = { emailShortcode: "EML-22222", pdfChecksum };
    const linked = { ...input, purchaseShortcode: "PUR-22222" };
    expect(repairReceiptRequest.parse(linked)).toEqual(linked);
    expect(
      repairReceiptRequest.safeParse({ ...input, orderId: "order-1" }).success,
    ).toBe(false);
    expect(
      repairReceiptRequest.safeParse({
        ...linked,
        continuation: { checksum: "b".repeat(64), byteOffset: 100 },
      }).success,
    ).toBe(false);
  });

  it("offers a repair Run exactly five writes, and never to a script", () => {
    const write = purchaseAgentToolCatalog("purchase_repair").find(
      ({ name }) => name === "run",
    );
    const writes = [
      "itemize_purchase",
      "fill_from_billing",
      "save_order_page",
      "link_products",
      "save_product_cover",
    ] as const;
    expect(PURCHASE_REPAIR_WRITES).toEqual(writes);
    expect(write?.inputSchema).toMatchObject({
      properties: { action: { enum: [...writes, "describe"] } },
    });
    // Pi needs no turn to look an input up.
    for (const name of writes)
      expect(write?.description).toContain(
        `${name} input: {"type":"object","properties":{"requestKey":`,
      );
    expect(write?.description).toContain("do not call describe");
    expect(write?.description).not.toMatch(
      /lifecycle|start_repair|undo_repair_write|set_repair_writes|runId/,
    );
    expect([...runPurposePolicy("purchase_repair").capabilities]).toEqual(
      writes,
    );
    for (const purpose of runPurpose.options)
      for (const write of writes)
        expect(runHasCapability(purpose, write)).toBe(
          purpose === "purchase_repair",
        );
    for (const purpose of ["mail_import", "photo_inventory"] as const)
      expect(JSON.stringify(purchaseAgentToolCatalog(purpose))).not.toContain(
        "- itemize_purchase:",
      );
    for (const action of writes)
      expect(
        scriptActionDisposition("mcp__cubby__run", action, "purchase_repair"),
      ).toBe("refused");
    for (const action of ["undo_repair_write", "set_repair_writes"])
      expect(requiresMemberSession(`run.${action}`)).toBe(true);
  });

  it("publishes only private context and catalog matches to a repair Run and its scripts", () => {
    const tools = purchaseAgentToolCatalog("purchase_repair");
    expect(tools.map(({ name }) => name)).toEqual(["run_read", "run"]);
    expect(tools[0]?.description).toContain("- repair_context:");
    expect(tools[0]?.description).toContain("- repair_products:");
    expect(tools[0]?.description).toMatch(/- repair_receipt:.*pdfChecksum/);
    expect(tools[0]?.description).toContain("- repair_shop:");
    expect(tools[0]?.description).toContain("- repair_image:");
    for (const purpose of [
      "purchase_repair",
      "mail_import",
      "photo_inventory",
    ] as const) {
      expect(
        scriptActionDisposition(
          "mcp__cubby__run_read",
          "repair_image",
          purpose,
        ),
      ).toBe(purpose === "purchase_repair" ? "read" : "refused");
      expect(
        scriptActionDisposition("mcp__cubby__run_read", "repair_shop", purpose),
      ).toBe(purpose === "purchase_repair" ? "read" : "refused");
      expect(
        scriptActionDisposition(
          "mcp__cubby__run_read",
          "repair_receipt",
          purpose,
        ),
      ).toBe(purpose === "purchase_repair" ? "read" : "refused");
      expect(
        scriptActionDisposition(
          "mcp__cubby__run_read",
          "repair_products",
          purpose,
        ),
      ).toBe(purpose === "purchase_repair" ? "read" : "refused");
    }
    for (const catalog of [tools, compiled.tools]) {
      const description = catalog.find(
        (tool) => tool.name === "run_read",
      )?.description;
      expect(description).toContain("orderNumbers");
      expect(description).toContain(
        "linkedTransactions covers only accounts owned by this member",
      );
      expect(description).toContain(
        "settlementStatus covers the whole purchase across pages",
      );
      expect(description).toContain(
        "match can include verified posted payments by other owners",
      );
    }
    expect(tools[0]?.description).not.toMatch(
      /^- repair_context:.*purchaseShortcode/m,
    );
    expect(tools[0]?.description).not.toContain("- work_snapshot:");
    expect(
      scriptActionDisposition(
        "mcp__cubby__run_read",
        "repair_context",
        "purchase_repair",
      ),
    ).toBe("read");
    expect(
      scriptActionDisposition(
        "mcp__cubby__run_read",
        "repair_context",
        "mail_import",
      ),
    ).toBe("refused");
    expect(
      scriptActionDisposition(
        "mcp__cubby__run_read",
        "work_snapshot",
        "purchase_repair",
      ),
    ).toBe("refused");
    expect(
      scriptActionDisposition(
        "mcp__cubby__entity_read",
        "get",
        "purchase_repair",
      ),
    ).toBe("refused");
    expect(scriptActionDisposition("browser_read", "", "purchase_repair")).toBe(
      "refused",
    );
  });
});
