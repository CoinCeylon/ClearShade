/*
 * Imported first by main.tsx, before any module that builds a zod schema.
 *
 * zod is faster when it may compile its checks with `new Function`, and each object schema finds
 * out by trying when it is built. The bank node's Content-Security-Policy forbids that, rightly,
 * and the browser reports every try as a violation. Telling zod not to try keeps the console's
 * log clean, so a violation that does show up there means something.
 */
import { z } from "zod";

z.config({ jitless: true });
