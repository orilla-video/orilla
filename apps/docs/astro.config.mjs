import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import starlightOpenAPI, { openAPISidebarGroups } from "starlight-openapi";
import { loadEnv } from "vite";
import { fileURLToPath } from "node:url";

const env = loadEnv(
  process.env.NODE_ENV || "development",
  fileURLToPath(new URL(".", import.meta.url)),
  "PUBLIC_",
);

export default defineConfig({
  site: env.PUBLIC_DOCS_URL,
  trailingSlash: "always",
  redirects: {
    "/primeros-pasos/": "/getting-started/",
    "/usar-orilla/": "/dashboard-guide/",
    "/cuenta/": "/account/",
    "/integraciones/sdk/": "/integrations/sdk/",
    "/integraciones/subidas/": "/integrations/uploads/",
    "/integraciones/webhooks/": "/integrations/webhooks/",
    "/video/importar/": "/video/imports/",
    "/video/opciones/": "/video/options/",
    "/video/recortes/": "/video/clips/",
    "/reproductor/": "/player/",
    "/seguridad/": "/security/",
    "/analiticas/": "/analytics/",
    "/datos/comparaciones/": "/data/comparisons/",
    "/datos/monitoring/": "/data/monitoring/",
    "/datos/notificaciones/": "/data/notifications/",
    "/consumo/": "/usage/",
    "/desarrollo-local/": "/local-development/",
    "/despliegue/": "/deployment/",
    "/referencia/limites/": "/reference/limits/",
    "/referencia/estado/": "/reference/status/",
    "/referencia/api/": "/reference/api/",
  },
  integrations: [
    starlight({
      title: "orilla.",
      logo: {
        src: "./public/brand/orilla-logo-white.svg",
        alt: "Orilla",
        replacesTitle: true,
      },
      description: "Guides, integrations, and reference for Orilla Video.",
      defaultLocale: "root",
      locales: { root: { label: "English", lang: "en" } },
      favicon: "/favicon.svg",
      customCss: ["@fontsource-variable/manrope", "./src/styles/custom.css"],
      components: {
        Footer: "./src/components/Footer.astro",
        SocialIcons: "./src/components/SiteLinks.astro",
      },
      sidebar: [
        {
          label: "Get started",
          items: [
            { label: "Welcome to Orilla", slug: "" },
            { label: "Why Orilla", slug: "why-orilla" },
            { label: "Fundamentals", slug: "fundamentals" },
            { label: "Getting started", slug: "getting-started" },
            { label: "Your first video with the API", slug: "quickstart" },
            { label: "Using the dashboard", slug: "dashboard-guide" },
            { label: "TypeScript SDK", slug: "integrations/sdk" },
            { label: "Webhooks", slug: "integrations/webhooks" },
          ],
        },
        {
          label: "Upload and prepare",
          items: [
            { label: "Uploads and tracks", slug: "integrations/uploads" },
            { label: "URL and HLS imports", slug: "video/imports" },
            {
              label: "Quality, watermarks, and testing",
              slug: "video/options",
            },
          ],
        },
        {
          label: "Play and share",
          items: [
            { label: "Player and embeds", slug: "player" },
            { label: "Share a clip", slug: "video/clips" },
            { label: "Access and security", slug: "security" },
          ],
        },
        {
          label: "Analyze and measure",
          items: [
            { label: "Playback analytics", slug: "analytics" },
            { label: "Comparisons and insights", slug: "data/comparisons" },
            { label: "Monitoring and real time", slug: "data/monitoring" },
            { label: "Alerts and notifications", slug: "data/notifications" },
            { label: "Usage and CSV", slug: "usage" },
          ],
        },
        {
          label: "Operate your installation",
          items: [
            { label: "Account and recovery", slug: "account" },
            { label: "Local development", slug: "local-development" },
            { label: "Docker Compose", slug: "deployment" },
            { label: "Formats and limits", slug: "reference/limits" },
            {
              label: "Implementation and validation",
              slug: "reference/status",
            },
            { label: "About the API reference", slug: "reference/api" },
          ],
        },
        ...openAPISidebarGroups,
      ],
      plugins: [
        starlightOpenAPI([
          {
            base: "api",
            label: "API reference",
            // The pinned parser escapes file URLs a second time. Pass literal
            // spaces so checkouts such as "Orilla Core" resolve correctly.
            schema: new URL(
              "./schema/openapi.json",
              import.meta.url,
            ).href.replaceAll("%20", " "),
            collapsed: true,
          },
        ]),
      ],
      credits: false,
    }),
  ],
});
