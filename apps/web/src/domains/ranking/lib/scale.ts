/**
 * Concert display scale: the one place a concert set's fitted strength becomes
 * the 1-10 star "power rank" a reader sees.
 *
 * Concert-only. The solver works in theta (an unbounded log-odds strength) and
 * never imports this module, so Recipes and other rankings get neither the star
 * calibration nor the recency boost. Constants match the legacy concert ranker
 * so concert displays stay identical.
 */

/**
 * Stars per unit of fitted strength.
 *
 * Calibrated, not derived: chosen by refitting a real comparison log across
 * candidate mappings. Linear keeps the fit's own spacing so a clear leader
 * displays as one; a logistic squash bunched the top of the field. Above ~0.9
 * the top bunches against the ceiling; below ~0.65 the field stops using the
 * scale.
 */
const STARS_PER_THETA = 0.7;

const RATING_MIDPOINT = 5.5;
const RATING_HALF_RANGE = 4.5;
/** Stars between a gut 10 and the midpoint, i.e. 8.5 - 5.5. */
const SEED_STAR_REACH = 3;

/**
 * Half-width of the gut-rating seed spread, in theta units.
 *
 * Derived so a never-compared set displays exactly what the pre-fit scale gave
 * it: gut 10 -> 8.5 stars, gut 1 -> 2.5, unrated -> 5.5.
 */
const SEED_HALF_SPREAD = SEED_STAR_REACH / STARS_PER_THETA;

/** Prior strength for a set, from its 1-10 gut rating. Unrated sets sit at the midpoint. */
export function seedThetaFromRating(rating?: number): number {
  if (rating === undefined) return 0;
  return ((rating - RATING_MIDPOINT) / RATING_HALF_RANGE) * SEED_HALF_SPREAD;
}

/**
 * Map a fitted strength onto the star scale.
 *
 * Deliberately not clamped: this is the sort key, and clamping would collapse
 * the order of sets past a rail. Clamping is `roundStars`'s job, at display.
 */
export function starsFromTheta(theta: number): number {
  return RATING_MIDPOINT + STARS_PER_THETA * theta;
}

/** Clamp and round a star score for display. */
export function roundStars(stars: number): number {
  return Math.round(Math.max(1, Math.min(10, stars)) * 10) / 10;
}

// Recency weighting: older concerts get boosted to counteract fresh-memory bias.
const RECENCY_MIN_BOOST = -0.5; // stars, for a concert that just happened
const RECENCY_MAX_BOOST = 0.5; // stars, once a concert is fully "aged"
const FULL_WEIGHT_DAYS = 548; // ~1.5 years to reach the maximum
const MS_PER_DAY = 86_400_000;

/**
 * Recency adjustment, as an offset on the 1-10 star scale.
 *
 * A deliberate thumb on the scale, not a measurement: every comparison is made
 * from present-day memory. `now` is required so callers pass one explicit clock
 * to every fit they compare.
 */
export function getRecencyBoost(concertDate: Date, now: Date): number {
  const daysSince = (now.getTime() - concertDate.getTime()) / MS_PER_DAY;
  const ageFactor = Math.min(1, Math.max(0, daysSince / FULL_WEIGHT_DAYS));
  const boost =
    RECENCY_MIN_BOOST + (RECENCY_MAX_BOOST - RECENCY_MIN_BOOST) * ageFactor;
  return Math.round(boost * 100) / 100;
}

/**
 * Apply the recency adjustment to a star score.
 *
 * An offset in star space, not a multiplier on strength: strength is log-odds
 * with an arbitrary zero, so a ratio applied to it has no fixed meaning.
 * Unclamped, for the same reason as `starsFromTheta`: this feeds the sort.
 */
export function applyRecencyToStars(
  stars: number,
  concertDate: Date,
  now: Date,
): number {
  return stars + getRecencyBoost(concertDate, now);
}
