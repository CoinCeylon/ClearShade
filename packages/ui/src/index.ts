/**
 * @clearshade/ui: the design system shared by the platform web app and the bank console.
 *
 * Rule (threat T24): nothing in this package fetches data or knows an API URL. The bank console
 * imports it and must talk only to its own bank node.
 *
 * The moving sea is a separate entry, `@clearshade/ui/scene`, so its shader loads only where it is used.
 */
export { cn } from "./cn.js";
export * from "./primitives.js";
export * from "./overlays.js";
export * from "./privacy-label.js";
export * from "./states.js";
export * from "./stepper.js";
export * from "./toast.js";
