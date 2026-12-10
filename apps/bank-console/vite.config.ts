import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/*
 * One build serves every bank. Nothing bank-specific is compiled in: there are no VITE_* variables,
 * and the name, theme and roles come from the node's `GET /api/config` when the page loads.
 */
export default defineConfig({
  base: "/",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // The polyfill is an inline script, which the node's Content-Security-Policy refuses.
    modulePreload: { polyfill: false },
    // Small files stay files: an inlined `data:` font or script would need a wider policy.
    assetsInlineLimit: 0,
  },
  server: {
    port: 5180,
    // `pnpm dev` shows the pages with live reload; the node API comes from the stand-in for Bank A
    // (`pnpm stand-in`), which answers only to its own host name.
    proxy: { "/api": { target: "http://127.0.0.1:4101", headers: { host: "bank-a.localhost:4101" } } },
  },
});
