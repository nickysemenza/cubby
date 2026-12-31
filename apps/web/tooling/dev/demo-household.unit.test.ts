import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { expect, test } from "vite-plus/test";

import { mediaWasm } from "~/server/wasm-media";
import {
  demoHouseholdDirectory,
  readDemoHousehold,
  sourcesSchema,
} from "cubby/demo-household";

test("demo household photos match the licensed files and capture metadata", async () => {
  const story = await readDemoHousehold();
  const sources = sourcesSchema.parse(
    JSON.parse(
      await readFile(new URL("SOURCES.json", demoHouseholdDirectory), "utf8"),
    ),
  );
  const directory = new URL("photos/", demoHouseholdDirectory);
  const filenames = story.photos.map(({ file }) => file).sort();
  expect(Object.keys(sources).sort()).toEqual(filenames);
  expect((await readdir(directory)).sort()).toEqual(filenames);

  let total = 0;
  for (const photo of story.photos) {
    const bytes = await readFile(new URL(photo.file, directory));
    const source = sources[photo.file];
    assert.ok(source, photo.file);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      source.sha256,
      photo.file,
    );
    total += bytes.length;
    const info = mediaWasm.inspect_image_bytes(bytes, {
      declared_content_type: "image/jpeg",
      read_dimensions: true,
      probe_render: false,
      extract_metadata: true,
      check_blank_capture: false,
    });
    assert.ok(info.width && info.width <= 1024, `${photo.file} width`);
    assert.ok(info.height && info.height <= 1024, `${photo.file} height`);
    assert.equal(
      info.metadata?.captured_at_ms,
      Date.parse(photo.capturedAt),
      photo.file,
    );
    const offset =
      (Number(photo.offset.slice(1, 3)) * 60 + Number(photo.offset.slice(4))) *
      (photo.offset.startsWith("-") ? -1 : 1);
    assert.equal(info.metadata?.captured_at_offset_minutes, offset, photo.file);
    const location = info.metadata?.location;
    if (photo.gps) {
      assert.ok(location, photo.file);
      assert.ok(
        Math.abs(location.lat - photo.gps.latitude) < 0.00001,
        photo.file,
      );
      assert.ok(
        Math.abs(location.lng - photo.gps.longitude) < 0.00001,
        photo.file,
      );
    } else {
      assert.equal(location ?? null, null, photo.file);
    }
    assert.equal(info.metadata?.camera ?? null, null, photo.file);
  }
  expect(total).toBeLessThan(3_000_000);
});

test("demo household answers cover the surrounding photos for each meal", async () => {
  const story = await readDemoHousehold();
  const dates = new Map(
    story.photos.map(({ file, capturedAt }) => [file, Date.parse(capturedAt)]),
  );
  const restaurants = new Set(story.restaurants.map(({ id }) => id));
  const recipes = new Set(story.recipes.map(({ id }) => id));
  for (const meal of story.meals) {
    if (meal.recipe) assert.ok(recipes.has(meal.recipe), meal.id);
    if (meal.restaurant) assert.ok(restaurants.has(meal.restaurant), meal.id);
    const answers = [
      ...meal.expected.picked,
      ...meal.expected.leftOut.map(({ file }) => file),
    ];
    for (const file of answers) assert.ok(dates.has(file), meal.id);
    const pickedDates = meal.expected.picked.map(
      (file) => dates.get(file) ?? NaN,
    );
    const context = 3 * 60 * 60 * 1000;
    const surrounding = story.photos.filter(({ capturedAt }) => {
      const date = Date.parse(capturedAt);
      return (
        date >= Math.min(...pickedDates) - context &&
        date <= Math.max(...pickedDates) + context
      );
    });
    assert.deepEqual(
      answers.sort(),
      surrounding.map(({ file }) => file).sort(),
      meal.id,
    );
  }
  const visitRestaurants = story.visits
    .map(({ restaurant }) => restaurant)
    .sort();
  expect(visitRestaurants).toEqual([...restaurants].sort());
  for (const visit of story.visits) {
    assert.ok(visit.day.startsWith("2026-01-"), visit.name);
    assert.ok(!story.meals.some(({ name }) => name === visit.name), visit.name);
    assert.ok(
      story.charges.some(
        ({ restaurant, description }) =>
          restaurant === visit.restaurant && description === visit.description,
      ),
      visit.name,
    );
  }
  for (const charge of story.charges)
    expect(restaurants.has(charge.restaurant)).toBe(true);
});
