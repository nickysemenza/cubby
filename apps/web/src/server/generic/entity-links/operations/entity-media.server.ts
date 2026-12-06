import { entityMediaContract } from "~/contracts/entity-media.contract";
import {
  getEntityDisplayImages,
  setEntityCoverPreference,
  setEntityImageHidden,
  setImageSubjectAssociations,
  setShipmentItemMemberships,
} from "~/server/generic/entity-links/repo/entity-media";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const entityMediaHandlers = implementOperationDomain(
  entityMediaContract,
  {
    displayImages: (context, input) =>
      getEntityDisplayImages(context.db, input.refs),
    setCoverPreference: (context, input) =>
      setEntityCoverPreference(context.db, input),
    setImageHidden: (context, input) => setEntityImageHidden(context.db, input),
    setImageSubjects: (context, input) =>
      setImageSubjectAssociations(context.db, input),
    setShipmentItems: (context, input) =>
      setShipmentItemMemberships(context.db, input),
  },
);
