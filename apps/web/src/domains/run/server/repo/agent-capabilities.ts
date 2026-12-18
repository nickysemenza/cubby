import type { ActorContext } from "@cubby/schemas/context";
import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { z } from "zod";

import { requiresMemberSession } from "~/contracts/mcp-member-controls";
import { createAppError } from "~/server/errors/app-error";

export function requireMemberControl(actor: ActorContext) {
  if (actor.agentId?.startsWith("pi:")) throw memberControlRequired();
}

function memberControlRequired() {
  return createAppError(
    "RUN_CONTROL_REFUSED",
    "This action requires the member's own session.",
  );
}

const disposesOriginal = z.object({ kind: z.literal("unrelated") });

export function assertPiControl(action: string, args: AgentToolArguments) {
  if (
    requiresMemberSession(action) ||
    (action === "purchase_import.mail_resolve" &&
      disposesOriginal.safeParse(args.disposition).success) ||
    (action === "entity.merge" && args.entity === "ingredient") ||
    (action === "run.lifecycle" && args.controlAction !== "cancel")
  )
    throw memberControlRequired();
}
