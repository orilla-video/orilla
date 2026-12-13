import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/",
  plugins: [react()],
  build: {
    outDir: "../../dist/embed",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        entryFileNames: "embed-assets/[name]-[hash].js",
        chunkFileNames: "embed-assets/[name]-[hash].js",
        assetFileNames: "embed-assets/[name]-[hash][extname]",
      },
    },
  },
});
