import type { CloudAccessory, CloudTint } from "@/home/PrivateCloudCharacter";
import type { ColourId, ShapeId } from "./botShapes";

/**
 * Maps backend-validated bot `shape` IDs onto Cloud Companion accessories so all custom bots
 * render as cohesive volumetric clouds while remaining 100% compatible with `/api/bots`.
 */
export function shapeToCloudAccessory(shape: ShapeId): CloudAccessory {
  switch (shape) {
    case "drop":
    case "moon":
      return "glasses";
    case "comet":
    case "ghost":
      return "headphones";
    case "sprout":
    case "clover":
    case "bloom":
    case "petal":
      return "sprout";
    case "bean":
    case "squish":
      return "visor";
    case "star":
      return "halo";
    case "pebble":
    case "cloud":
    default:
      return "none";
  }
}

/**
 * Maps backend-validated bot `colour` IDs onto Cloud Companion subsurface tints.
 */
export function colourToCloudTint(colour: ColourId): CloudTint {
  switch (colour) {
    // Slate is the roster’s neutral color. Use it for Classic White without changing the saved catalog.
    case "slate":
      return "white";
    case "teal":
      return "sky";
    case "green":
    case "lime":
      return "emerald";
    case "yellow":
    case "orange":
      return "amber";
    case "red":
    case "pink":
      return "rose";
    case "blue":
    case "indigo":
    case "purple":
    default:
      return "cobalt";
  }
}

export const CLOUD_ACCESSORY_OPTIONS: ReadonlyArray<{
  shape: ShapeId;
  accessory: CloudAccessory;
  label: string;
}> = [
  { shape: "pebble", accessory: "none", label: "Classic" },
  { shape: "drop", accessory: "glasses", label: "Glasses" },
  { shape: "comet", accessory: "headphones", label: "Headphones" },
  { shape: "sprout", accessory: "sprout", label: "Sprout" },
  { shape: "bean", accessory: "visor", label: "Visor" },
  { shape: "star", accessory: "halo", label: "Halo" },
];

export const CLOUD_TINT_OPTIONS: ReadonlyArray<{
  colour: ColourId;
  tint: CloudTint;
  label: string;
  swatch: string;
}> = [
  { colour: "slate", tint: "white", label: "Classic White", swatch: "#FFFFFF" },
  { colour: "blue", tint: "cobalt", label: "Cobalt", swatch: "#4F46E5" },
  { colour: "teal", tint: "sky", label: "Sky", swatch: "#0284C7" },
  { colour: "green", tint: "emerald", label: "Emerald", swatch: "#059669" },
  { colour: "orange", tint: "amber", label: "Amber", swatch: "#D97706" },
  { colour: "pink", tint: "rose", label: "Rose", swatch: "#E11D48" },
];
