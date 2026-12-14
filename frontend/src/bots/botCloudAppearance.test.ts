import { expect, test } from "bun:test";
import {
  CLOUD_ACCESSORY_OPTIONS,
  CLOUD_TINT_OPTIONS,
  colourToCloudTint,
  shapeToCloudAccessory,
} from "./botCloudAppearance";
import { BOT_COLOUR_IDS, BOT_SHAPES } from "./botShapes";

test("every backend shape maps deterministically to a cloud accessory", () => {
  for (const shape of BOT_SHAPES) {
    const accessory = shapeToCloudAccessory(shape);
    expect(["none", "glasses", "headphones", "sprout", "visor", "halo"]).toContain(accessory);
  }
  expect(shapeToCloudAccessory("pebble")).toBe("none");
  expect(shapeToCloudAccessory("comet")).toBe("headphones");
  expect(shapeToCloudAccessory("sprout")).toBe("sprout");
  expect(shapeToCloudAccessory("star")).toBe("halo");
});

test("every backend colour maps deterministically to a cloud tint", () => {
  for (const colour of BOT_COLOUR_IDS) {
    const tint = colourToCloudTint(colour);
    expect(["white", "cobalt", "sky", "emerald", "amber", "rose"]).toContain(tint);
  }
  expect(colourToCloudTint("slate")).toBe("white");
  expect(colourToCloudTint("blue")).toBe("cobalt");
  expect(colourToCloudTint("teal")).toBe("sky");
  expect(colourToCloudTint("green")).toBe("emerald");
  expect(colourToCloudTint("orange")).toBe("amber");
  expect(colourToCloudTint("pink")).toBe("rose");
});

test("curated accessory and color options use valid backend catalog IDs", () => {
  expect(CLOUD_ACCESSORY_OPTIONS).toHaveLength(6);
  for (const opt of CLOUD_ACCESSORY_OPTIONS) {
    expect(BOT_SHAPES).toContain(opt.shape);
    expect(shapeToCloudAccessory(opt.shape)).toBe(opt.accessory);
  }

  expect(CLOUD_TINT_OPTIONS).toHaveLength(6);
  expect(new Set(CLOUD_TINT_OPTIONS.map(opt => opt.tint)).size).toBe(6);
  for (const opt of CLOUD_TINT_OPTIONS) {
    expect(BOT_COLOUR_IDS).toContain(opt.colour);
    expect(colourToCloudTint(opt.colour)).toBe(opt.tint);
  }
});
