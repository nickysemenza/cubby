import { z } from "zod";
import { locationRefOut } from "./location-fields";

z.globalRegistry.add(locationRefOut, {
  ...z.globalRegistry.get(locationRefOut),
  id: "RecommendationLocationTarget",
});
