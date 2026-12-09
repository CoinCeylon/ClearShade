/*
 * The 3D sea, kept in its own entry (`@clearshade/ui/scene`) so three.js is downloaded only by the
 * pages that draw it. Load it with a dynamic import and no server rendering.
 */
export { SeaScene, type SeaSceneProps } from "./SeaScene.js";
export type { SeaMode } from "./sea.js";
