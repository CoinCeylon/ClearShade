/*
 * The moving sea, kept in its own entry (`@clearshade/ui/scene`) so its shader is downloaded only
 * by the pages that draw it. Load it with a dynamic import and no server rendering.
 */
export { LivingPhoto, type LivingPhotoProps } from "./LivingPhoto.js";
export type { PhotoFraming, PhotoScene } from "./living-photo.js";
