import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
  build: {
    // Hashed file names let static assets be cached forever (see public/_headers).
    assetsDir: "assets",
    // Worker source maps are uploaded privately for stack traces (upload_source_maps).
    sourcemap: true,
  },
  environments: {
    // Don't publish browser source maps.
    client: { build: { sourcemap: false } },
  },
});
