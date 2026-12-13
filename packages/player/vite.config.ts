import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
const element = process.env.PLAYER_BUILD === "element";
export default defineConfig({
  plugins: [react()],
  define: element
    ? { "process.env.NODE_ENV": JSON.stringify("production") }
    : {},
  build: {
    minify: true,
    outDir: fileURLToPath(
      new URL(
        element ? "../../dist/player/element" : "../../dist/player/react",
        import.meta.url,
      ),
    ),
    emptyOutDir: true,
    lib: {
      entry: fileURLToPath(
        new URL(
          element ? "./src/element.tsx" : "./src/index.ts",
          import.meta.url,
        ),
      ),
      formats: ["es"],
      fileName: () => (element ? "orilla-player.js" : "index.js"),
      cssFileName: "player",
    },
    rolldownOptions: {
      external: element
        ? []
        : [
            "react",
            "react/jsx-runtime",
            "react-dom/client",
            "react-dom",
            "react-compiler-runtime",
          ],
    },
  },
});
