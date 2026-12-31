import { z } from "zod";

export const MEAL_RESTAURANT_MATCH_RADIUS_METERS = 75;
export const MEAL_RESTAURANT_MAX_GPS_ACCURACY_METERS = 100;
export const MEAL_HOME_FALLBACK_RADIUS_METERS = 150;

export const restaurantPlaceInput = z.object({
  name: z.string().trim().min(1).max(200),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  address: z.string().trim().max(300).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  region: z.string().trim().max(120).nullable().optional(),
  country: z.string().trim().max(120).nullable().optional(),
});
