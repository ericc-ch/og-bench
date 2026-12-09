import { CACHE_OFF, createEngine } from "../../takumi/src/engine.ts";

export default createEngine({
  id: "takumi-nocache",
  cache: CACHE_OFF,
});
