import { describe, expect, it } from "vite-plus/test";

import { deriveMealPhotoHome } from "./photo-shelf-context";

const today = "2026-06-30";
const dated = (points: { lat: number; lng: number }[], month = "06") =>
  points.map((point, index) => ({
    date: `2026-${month}-${String(1 + index * 4).padStart(2, "0")}`,
    point,
  }));

describe("saved meal photo home", () => {
  it("finds a cluster across longitude wrapping", () => {
    expect(
      deriveMealPhotoHome(
        dated([
          { lat: 40, lng: 179.9998 },
          { lat: 40, lng: 179.9999 },
          { lat: 40, lng: 180 },
          { lat: 40, lng: -179.9999 },
          { lat: 40, lng: -179.9998 },
          { lat: 41, lng: 12 },
        ]),
        today,
      ),
    ).toEqual({ lat: 40, lng: -180, radiusMeters: 150 });
  });

  it("does not count home days again in a nearby runner-up", () => {
    const home = { lat: 40.0003, lng: 30 };
    const visits = Array.from({ length: 23 }, (_, i) => ({
      date: `2026-06-${String(i + 1).padStart(2, "0")}`,
      point: i === 0 ? home : { ...home, lat: 40.00085 },
    }));
    expect(
      deriveMealPhotoHome(
        [...visits, { date: today, point: { lat: 40.0021, lng: 30 } }],
        today,
      ),
    ).toMatchObject({ ...home, lat: 40.00085 });
  });

  it("requires dates spanning two weeks and twice the support of a runner-up", () => {
    const a = { lat: 40, lng: 30 };
    const b = { lat: 42, lng: 30 };
    expect(
      deriveMealPhotoHome(
        Array.from({ length: 9 }, () => ({ date: today, point: a })),
        today,
      ),
    ).toBeNull();
    expect(
      deriveMealPhotoHome(
        [
          ...dated(Array.from({ length: 6 }, () => a)),
          ...dated(Array.from({ length: 6 }, () => b)),
        ],
        today,
      ),
    ).toBeNull();
  });

  it("prefers a supported recent location after a move and can fall back to older evidence", () => {
    const a = { lat: 40, lng: 30 };
    const b = { lat: 42, lng: 30 };
    const recent = dated(Array.from({ length: 6 }, () => a));
    const older = [
      ...dated(
        Array.from({ length: 6 }, () => b),
        "02",
      ),
      ...dated(
        Array.from({ length: 5 }, () => b),
        "03",
      ),
    ];
    expect(deriveMealPhotoHome([...recent, ...older], today)).toMatchObject(a);
    expect(deriveMealPhotoHome(older, today)).toMatchObject(b);
  });
});
