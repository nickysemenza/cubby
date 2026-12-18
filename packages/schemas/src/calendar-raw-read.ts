/** Internal occurrence assembly. Public Calendar sources use canonical field envelopes. */
import { z } from "zod";
import { displayImagesField } from "./display-images";
import {
  calendarMealItem,
  calendarTaskItem,
  calendarExpenseItem,
  calendarPurchaseItem,
  calendarProjectItem,
  calendarPlantingItem,
  calendarShipmentItem,
  calendarOutingItem,
  rawCalendarMealSource,
  rawCalendarTaskSource,
  rawCalendarExpenseSource,
  rawCalendarPurchaseSource,
  rawCalendarProjectSource,
  rawCalendarPlantingSource,
  rawCalendarShipmentSource,
  rawCalendarOutingSource,
} from "./calendar";
const media = { displayImages: displayImagesField.default([]) };
const rawCalendarItem = z.discriminatedUnion("kind", [
  calendarMealItem.extend({ ...media, source: rawCalendarMealSource }),
  calendarTaskItem.extend({ ...media, source: rawCalendarTaskSource }),
  calendarExpenseItem.extend({ ...media, source: rawCalendarExpenseSource }),
  calendarPurchaseItem.extend({
    ...media,
    source: rawCalendarPurchaseSource.optional(),
  }),
  calendarProjectItem.extend({ ...media, source: rawCalendarProjectSource }),
  calendarPlantingItem.extend({
    ...media,
    source: rawCalendarPlantingSource.optional(),
  }),
  calendarShipmentItem.extend({
    ...media,
    source: rawCalendarShipmentSource.optional(),
  }),
  calendarOutingItem.extend({
    ...media,
    source: rawCalendarOutingSource.optional(),
  }),
]);
export type RawCalendarItem = z.infer<typeof rawCalendarItem>;
