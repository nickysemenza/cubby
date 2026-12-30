import {
  recordShipmentEvidenceInput,
  recordShipmentEvidenceOut,
  associateShipmentInput,
  mergeShipmentInput,
  reassignShipmentEvidenceInput,
  editShipmentObservationInput,
  fetchShipmentTrackingLinksInput,
  fetchShipmentTrackingLinksOut,
  shipmentReferenceOut,
  shipmentTimelineInput,
  shipmentTimelineOut,
} from "@cubby/schemas/shipment-evidence";
import {
  shipmentSalesInput,
  shipmentSalesOutput,
} from "@cubby/schemas/shipment-fields";
import { webFetchProbeOut } from "@cubby/schemas/web-fetch";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

export const shipmentContract = defineContract(
  "shipment",
  {
    edit_observation: mutation({
      description:
        "Partially edit one retained observation using its observationId from shipments_read.timeline and current Shipment reference. Supply only changed fields in patch; omitted fields and source identity remain unchanged. Appends a reviewed revision, retains original captures and history, and protects it from source replay. A superseded observation refuses a different edit; read the current revision first. Interactive members only.",
      nativeModels: { input: "json", output: "json" },
      input: editShipmentObservationInput,
      output: shipmentReferenceOut,
      invalidates: ["shipment", "purchase"],
    }),
    reassign: mutation({
      description:
        "Explicitly move a misassociated source package and all its retained tracking observations to another Shipment. Use sourcePackageId from shipments_read.timeline; replay follows the corrected association.",
      input: reassignShipmentEvidenceInput,
      output: shipmentReferenceOut,
      invalidates: ["shipment", "purchase"],
    }),
    record: mutation({
      description:
        "Record shipment observations from an owned retained Email/checksum, an interactive tracking-page capture, or an exported SMS. Keep unmatched packages; never invent a Purchase. Carrier references are Vendors. Label creation or vendor shipped wording does not prove carrier possession. Repeated identical observations update first/last seen; all distinct sources and revisions remain retained. Nullable fields are still required: pass null when unknown. A Mail import Run records only from its claimed Email: shipmentId and every carrierId stay null (name carriers with carrierName or carrierClaims), every tracking number must be printed in that Email, and purchaseId is a Purchase already linked to it or null.",
      nativeModels: { input: "json", output: "json" },
      input: recordShipmentEvidenceInput,
      output: recordShipmentEvidenceOut,
      invalidates: ["shipment", "purchase"],
    }),
    associate: mutation({
      description:
        "Explicitly attach, detach or correct a Shipment's Purchase association. Interactive members can set parcelItems on an empty parcel already linked to this Purchase. Supply all proven lines together with distinct expenseId, productId and exact quantity. Undo this batch with undoParcelItems using the parcelItems audit entryKey and unchanged purchaseId. To review the association as well, supply parcelItem with expenseId, productId and quantity (default one) for a single complete Purchase line on an empty parcel. Require parcel-specific proof of the full quantity. Use action remove with the same identifiers and quantity, keeping purchaseId to retain the association or passing null to detach it. To undo a whole Shop import, send undoShopItems with its audit entryKey and unchanged purchaseId. A changed parcel blocks undo and a repeated sync respects removal. No financial or inventory effects.",
      input: associateShipmentInput,
      output: shipmentReferenceOut,
      invalidates: ["shipment", "purchase", "image"],
    }),
    merge: mutation({
      description:
        "Explicitly merge two proven duplicate packages, retaining observations and the old SHIP reference. Conflicting Purchase associations require correction first.",
      input: mergeShipmentInput,
      output: shipmentReferenceOut,
      invalidates: ["shipment", "purchase"],
    }),
    fetch_tracking_links: mutation({
      description:
        "Unwrap a retained Email's tracking links (click wrappers followed with an ephemeral per-trace cookie jar, action links refused) and register the allowlisted public tracking pages they open, or name a Shipment to use its registered pages. With poll (default) each active page is fetched now and its dated status or delivery estimate is recorded as a tracking_page capture. Carrier sites (UPS, FedEx, USPS) are never fetched. URLs in the output are redacted.",
      command: {
        label: "Fetch tracking links",
        confirmation: null,
        success: "Tracking pages checked",
        affectedEntities: ["shipment", "purchase"],
      },
      input: fetchShipmentTrackingLinksInput,
      output: fetchShipmentTrackingLinksOut,
      invalidates: ["shipment", "purchase"],
    }),
    replay_tracking_link: mutation({
      exposure: "view",
      note: "System → Fetches console replay of one recorded tracking-page fetch; agents poll through fetch_tracking_links",
      openWorld: true,
      description:
        "Re-read one registered tracking link from its row and poll it now, outside the schedule and the daily Browser Run budget. A closed link is refused.",
      input: z.strictObject({ trackingLinkId: z.uuid() }),
      output: webFetchProbeOut,
      invalidates: ["shipment", "purchase"],
    }),
    timeline: query({
      description:
        "Read retained observations and the deduplicated timeline. Match evidenceRef to observationEvidence in shipment audit changes when present. Older revisions may lack receipts. Exact durations require exact endpoints. Missing or conflicting evidence remains unknown.",
      nativeModels: { output: "json" },
      input: shipmentTimelineInput,
      output: shipmentTimelineOut,
      cache: { tags: [["shipment.timeline"]] },
    }),
    sales: query({
      exposure: "internal",
      input: shipmentSalesInput,
      output: shipmentSalesOutput,
      readPolicy: "strong",
      cache: {
        tags: [
          ["shipment"],
          ["purchase"],
          ["expense"],
          ["product"],
          ["vendor"],
          ["ledgerParty"],
          ["financialTransaction"],
        ],
      },
    }),
  },
  { exposure: "capability", mcpToolGroup: "shipments" },
);
