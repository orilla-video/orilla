---
title: Deploy on your infrastructure
description: Start Orilla with the repository Docker Compose stack and prepare an installation with your own domains.
slug: deployment
---

The repository includes `Dockerfile` and `compose.production.yml`. The platform stack contains a gateway, API/dashboard, video and webhook workers, PostgreSQL, and SeaweedFS. The two public websites are independent static sites.

## Try the stack on your machine

Install Git, Docker and Compose v2. Clone [Orilla Core](https://github.com/orilla-video/orilla) into a new directory.

```sh
git clone https://github.com/orilla-video/orilla.git
cd orilla
./orilla up
```

Open `http://127.0.0.1:18080`. Use the initial credentials in `.local/orilla/credentials.json`, then change the password. Keep the whole directory private. The browser also needs access to the upload origin at `http://127.0.0.1:18338`.

The `init` service runs migrations and creates the first administrator. Repeating `./orilla up` preserves existing accounts and credentials. Check services with `./orilla status`, then use `./orilla stop` and `./orilla start` to pause and resume.

## Prepare a separate installation with your own domains

For advanced configuration, use a separate checkout and install developer dependencies with `pnpm install --frozen-lockfile`. Generate configuration with your chosen origins.

```sh
pnpm exec tsx scripts/setup-deployment.ts --name orilla \
  --origin https://video.example.com \
  --s3-origin https://uploads.example.com \
  --email admin@example.com
```

Replace the example domains. The platform origin serves the dashboard and API. The second origin exposes signed S3 uploads. Configure HTTPS and DNS before validating uploads. Start the stack with the generated environment.

```sh
docker compose --env-file .local/deployments/orilla/compose.env \
  -f compose.production.yml up --build -d
```

Running the generator again with the same name preserves credentials. To change an existing installation's origins, edit its variables while preserving data.

## Reverse proxy

Route the platform domain to the gateway on container port `8080` and the uploads domain to `8333`. Keep `PUBLIC_URL` and `S3_PUBLIC_ENDPOINT` set to the corresponding public HTTPS origins. Set the number of trusted proxy hops for your actual chain and restrict trusted proxies to the corresponding networks.

## Publish the landing page and documentation

Configure each site's public variables from its `.env.example`, using your final domains. Build separately:

```sh
pnpm build:site
pnpm build:docs
```

Publish `apps/site/dist` and `apps/docs/dist` as two static sites. They do not need a running Node server. `PUBLIC_*` variables are embedded at build time: rebuild after changing them. Do not use these variables for secrets.

## Persistence and maintenance

Preserve the project name and volumes when updating. PostgreSQL stores data; SeaweedFS stores media originals and outputs; the worker needs temporary processing space.

Your team manages capacity, restorable backups, updates, redundancy, and a CDN if needed. The initial stack uses one instance per service. It does not establish an availability or production capacity guarantee by itself.

## Email and account keys

Password recovery and incident email require `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, optional paired credentials, and `SMTP_TLS_MODE`. Relay acceptance does not guarantee inbox delivery. [Account and recovery](/account/) explains the link lifecycle.

MFA requires `MFA_ENCRYPTION_KEY`; incident destinations require `NOTIFICATION_ENCRYPTION_KEY`. These are dedicated, stable keys containing 32 bytes encoded as hexadecimal. Configure them in the private environment and back them up with the data they encrypt. They are not rotated automatically at startup. Without the corresponding key, the feature reports unavailability; the rest of the platform does not configure external providers automatically. See [notification channels](/data/notifications/).
