import { createEngine } from "./engine.ts";

export default createEngine({
  id: "takumi",
  // No cache option: the renderer keeps decoded images, SVG rasters and glyph
  // masks across requests, which is what a warm Worker gets.
});
