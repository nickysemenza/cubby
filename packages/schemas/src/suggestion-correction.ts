import { z } from "zod";

export const correctionAuthorityReceiptKinds = z.enum([
  "assessment_application",
  "saved_field",
]);
