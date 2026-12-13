import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5178,
    strictPort: true,
    // The API URL shown in the dashboard must also serve SDK and playback requests.
    // Keep these prefixes aligned with the gateway in infra/nginx.conf.
    proxy: {
      "^/(v1|video|data|data-export|system|dashboard|operator|health|media|stream|image|playback|embed|embed-assets|upload|docs|masters|downloads)(/|[?]|$)":
        {
          target: "http://127.0.0.1:4321",
          changeOrigin: true,
        },
    },
  },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});
