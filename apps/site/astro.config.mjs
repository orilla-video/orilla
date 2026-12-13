import { defineConfig } from "astro/config";
import { loadEnv } from "vite";
import { fileURLToPath } from "node:url";

const env = loadEnv(
  process.env.NODE_ENV || "development",
  fileURLToPath(new URL(".", import.meta.url)),
  "PUBLIC_",
);

export default defineConfig({
  site: env.PUBLIC_SITE_URL,
  trailingSlash: "always",
  vite: { server: { fs: { strict: true } } },
});
