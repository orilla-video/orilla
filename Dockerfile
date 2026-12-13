ARG NODE_IMAGE=docker.io/library/node:22.23.1-trixie-slim@sha256:4653dc205e772d0200f195ff333fe45157c5aa19385eab098f2af0517f982498
ARG NGINX_IMAGE=docker.io/library/nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
ARG STORAGE_IMAGE=docker.io/chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d

FROM ${NODE_IMAGE} AS build
ARG PNPM_VERSION=11.26.0
ENV CI=true PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /build
RUN npm install --global pnpm@${PNPM_VERSION}
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/docs/package.json apps/docs/
COPY apps/site/package.json apps/site/
RUN pnpm install --frozen-lockfile
COPY . .
RUN test ! -e .local && test ! -e .env && test ! -e .git \
    && pnpm build:server && pnpm build:web && pnpm build:embed \
    && pnpm prune --prod

FROM ${NODE_IMAGE} AS app
ARG SOURCE_COMMIT=development
ENV ORILLA_SOURCE_COMMIT=${SOURCE_COMMIT}
ARG FFMPEG_VERSION=7:7.1.5-0+deb13u1
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg=${FFMPEG_VERSION} \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /work && chown node:node /app /work
WORKDIR /app
COPY --from=build --chown=node:node /build/package.json ./package.json
COPY --from=build --chown=node:node /build/node_modules ./node_modules
COPY --from=build --chown=node:node /build/build/server ./
COPY --from=build --chown=node:node /build/packages/core/schema.sql ./packages/core/schema.sql
COPY --from=build --chown=node:node /build/dist/embed ./dist/embed
ENV NODE_ENV=production API_HOST=0.0.0.0
USER node
EXPOSE 4321
CMD ["node", "apps/api/src/index.js"]

FROM ${NGINX_IMAGE} AS gateway
COPY --from=build /build/dist/web /usr/share/nginx/html
COPY --chmod=644 infra/nginx.conf /etc/nginx/orilla.conf
COPY --chmod=755 infra/gateway-entrypoint.sh /gateway-entrypoint.sh
USER 101:101
EXPOSE 8080 8333
ENTRYPOINT ["/gateway-entrypoint.sh"]

FROM ${STORAGE_IMAGE} AS storage
USER root
RUN chown seaweed:seaweed /data
COPY --chmod=555 infra/seaweed-production-entrypoint.sh /orilla-entrypoint.sh
USER 1000:1000
ENTRYPOINT ["/orilla-entrypoint.sh"]
