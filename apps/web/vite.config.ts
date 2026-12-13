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
    proxy: Object.fromEntries(
      ["/v1", "/video/v1", "/data/v1", "/media", "/health", "/dashboard"].map(
        (path) => [
          path,
          { target: "http://127.0.0.1:4321", changeOrigin: true },
        ],
      ),
    ),
  },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});
