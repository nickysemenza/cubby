import type { WebSocket as CfWebSocket } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";

import { readDurableStorageStats } from "~/server/durable-storage-stats";
import {
  acceptDoorbell,
  refuseDoorbellMessage,
  ringDoorbell,
} from "~/server/lib/doorbell-socket";

import type { ImageProcessingCompanionRpc } from "./rpc";

/**
 * Owner of the `imageProcessing.work` doorbell. Postgres job state and leases
 * decide what is executable; a ring only tells companions to call
 * `imageProcessing.pull`, which claims, leases and assigns the work.
 */
export class ImageProcessingDurableObject
  extends DurableObject<Env>
  implements ImageProcessingCompanionRpc
{
  /** Read-only storage census for the storage page; never starts work. */
  storageStats() {
    return readDurableStorageStats(this.ctx.storage);
  }

  async fetch(request: Request): Promise<Response> {
    // Parked device work waits for any device: a new connection pulls at once.
    return acceptDoorbell(this.ctx, request, {
      type: "ring",
      topic: "imageProcessing.work",
    });
  }

  async ring(): Promise<number> {
    return ringDoorbell(this.ctx, {
      type: "ring",
      topic: "imageProcessing.work",
    });
  }

  webSocketMessage(socket: CfWebSocket): void {
    refuseDoorbellMessage(socket);
  }

  webSocketError(socket: CfWebSocket): void {
    socket.close(1011, "Image-processing subscription failed");
  }
}
