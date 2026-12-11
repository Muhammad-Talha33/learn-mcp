import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Builds the Worker for `cf dev`, `cf build` and `cf deploy`. Cloudflare's
// Vite plugin reads cloudflare.config.ts (and its mode) by itself. The
// widgets are built separately by scripts/build-widgets.ts, which ignores
// this file (configFile: false), because they run in the browser, not here.
export default defineConfig({
  plugins: [cloudflare()],
});
