import { specialistListReadProjection } from "~/entity/entity-list/list-read-demand";

export const imageListReadProjection = specialistListReadProjection({
  always: [
    "url",
    "status",
    "contentType",
    "renderStatus",
    "storageStatus",
    "representations",
  ],
  whenShown: { entity: ["associations"] },
});
