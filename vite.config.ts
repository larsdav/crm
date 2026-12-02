import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  // CRM_LOCAL_ONLY=1 keeps local dev/preview fully offline: Workers AI and
  // Vectorize (remote-only services) are left unbound and AI features switch off.
  plugins: [react(), tailwindcss(), cloudflare({ remoteBindings: !process.env.CRM_LOCAL_ONLY })],
  build: {
    // Hashed file names let static assets be cached forever (see public/_headers).
    assetsDir: "assets",
    // Worker source maps are uploaded privately for stack traces (upload_source_maps).
    sourcemap: true,
  },
  environments: {
    // Don't publish browser source maps; split stable vendor libraries into cacheable chunks.
    client: {
      build: {
        sourcemap: false,
        rollupOptions: {
          output: {
            manualChunks(id) {
              if (!id.includes("node_modules")) return undefined;
              if (id.includes("/react/") || id.includes("/react-dom/") || id.includes("/scheduler/")) return "vendor-react";
              if (id.includes("/@tanstack/")) return "vendor-tanstack";
              if (id.includes("/zod/")) return "vendor-zod";
              return undefined;
            },
          },
        },
      },
    },
  },
});
