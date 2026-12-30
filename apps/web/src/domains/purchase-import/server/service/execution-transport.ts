import {
  productRepairKind,
  purchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { agentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import {
  getChatModelConfig,
  paidChatEndpoint,
  supportedChatModelSchema,
} from "@cubby/schemas/values/ai/models";

import { scheduledProductResearchAllowed } from "~/domains/product/server/repo/unattended-product-research";
import {
  assertSelectedMailSources,
  readMailImportLineage,
  type RunExecutionIdentity,
} from "~/domains/purchase-import/server/repo/execution-lineage";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { readRun } from "~/domains/run/server/repo/ai-work-state";
import {
  assertExecutableRun,
  assertRunExecutable,
} from "~/domains/run/server/repo/execution-context";
import { quietHoursEnd } from "~/lib/household-date";
import {
  type GatewayFetchRoutes,
  type GatewayFetchRequest,
} from "~/server/ai/gateway-request";
import type { Database } from "~/server/db";

function runningOwnerMatches(
  live: RunExecutionIdentity | undefined,
  selected: RunExecutionIdentity,
) {
  return (
    live?.status === "running" &&
    !live.retiredAt &&
    live.actorUserId === selected.actorUserId &&
    live.ledgerPartyId === selected.ledgerPartyId
  );
}

async function selectedCoordinatorExecution(
  db: Database,
  runId: RunId,
  request: GatewayFetchRequest,
): Promise<boolean> {
  const model = supportedChatModelSchema.safeParse(
    (await request.query()).model,
  );
  const path = request.endpoint.split("?")[0] ?? "";
  if (
    model.success &&
    paidChatEndpoint(getChatModelConfig(model.data).gatewayProvider, path)
  ) {
    const selected = await readMailImportLineage(db, runId);
    if (!selected?.ledgerPartyId) return false;
    if (selected.status !== "running" || selected.retiredAt)
      throw new Error("Selected Email Run is no longer executable.");
    let current = selected;
    let input = mailResearchRunInput.safeParse(selected.input);
    const visited = new Set<RunId>([runId]);
    while (true) {
      if (current.retiredAt || current.parentRunId) return false;
      if (!input.success) return false;
      if (!current.predecessorRunId) {
        if (
          current.trigger !== "foreground" ||
          current.cause !== "member_request"
        )
          return false;
        break;
      }
      if (visited.has(current.predecessorRunId)) return false;
      visited.add(current.predecessorRunId);
      const predecessor = await readMailImportLineage(
        db,
        current.predecessorRunId,
      );
      if (!predecessor) return false;
      const previousInput = mailResearchRunInput.safeParse(predecessor.input);
      // A retry inherits only its owning member's exact frozen source subset.
      if (
        predecessor.actorUserId !== selected.actorUserId ||
        predecessor.ledgerPartyId !== selected.ledgerPartyId ||
        !previousInput.success ||
        !input.data.sources.every((source) =>
          previousInput.data.sources.some(
            (previous) =>
              previous.orderMailId === source.orderMailId &&
              previous.checksum === source.checksum,
          ),
        )
      )
        return false;
      current = predecessor;
      input = previousInput;
    }
    await assertSelectedMailSources(db, runId, selected.ledgerPartyId);
    const live = await readMailImportLineage(db, runId);
    if (!runningOwnerMatches(live, selected))
      throw new Error("Selected Email Run is no longer executable.");
    return true;
  }
  return false;
}

/** Run-bound paid fence: the Run, or the selected coordinator it continues, must still be executable. */
export function paidRunPreflight(
  db: Database,
  runId: RunId,
): NonNullable<GatewayFetchRoutes["beforePaidRequest"]> {
  return async (request) => {
    if (await selectedCoordinatorExecution(db, runId, request)) return;
    await assertRunExecutable(db, runId);
  };
}

/**
 * A coordinator send or independent photo check, record cohorts included: its Run stays
 * executable under the member's live Purchase Agent grant. A nested paid tool can reach this after its model turn
 * began at 22:59, so routine work waits out quiet hours here too.
 */
export async function assertCoordinatorSend(
  db: Database,
  runId: RunId,
  route: "paid" | "included_search" | "included_cover",
) {
  const owner = assertExecutableRun(await readRun(db, runId, { live: true }));
  if (route === "included_cover" && owner.purpose !== "purchase_repair")
    throw new Error("Expected a private included repair.");
  if (owner.purpose === "purchase_repair") {
    const scope = purchaseRepairRunInput.safeParse(owner.input).data;
    if (!scope) throw new Error("Cannot verify funding for this repair Run.");
    const restricted = "includedOnly" in scope && scope.includedOnly;
    if (route === "included_cover" && !restricted)
      throw new Error("Expected a private included repair.");
    if (
      (scope.kind === productRepairKind.enum.included_product_research &&
        route !== "included_search") ||
      (restricted && route !== "included_cover")
    )
      throw new Error("This Run only allows included credits and plan usage.");
    if (
      scope.kind === productRepairKind.enum.included_product_research &&
      owner.trigger === "scheduled" &&
      (!scope.researchGrantId ||
        !owner.actorUserId ||
        !owner.ledgerPartyId ||
        !(await scheduledProductResearchAllowed(
          db,
          { userId: owner.actorUserId, ledgerPartyId: owner.ledgerPartyId },
          {
            productId: parseEntityId("product", scope.productId),
            grantId: scope.researchGrantId,
            clientKey: owner.clientKey,
          },
        )))
    )
      throw new Error(
        "Unattended product research access or evidence changed.",
      );
  }
  if (
    !agentImportRunPurpose.safeParse(owner.purpose).success ||
    !owner.actorUserId ||
    !(await findActivePurchaseAgentGrant(db, owner.actorUserId))
  )
    throw new Error("The coordinator grant is no longer active.");
  if (
    (owner.trigger === "scheduled" || owner.trigger === "discovery") &&
    quietHoursEnd()
  )
    throw new Error("Routine paid requests wait until 07:00 Pacific.");
}
