---
title: TypeScript SDK
description: Install the TypeScript SDK and connect your backend to the Orilla API.
slug: integrations/sdk
---

`@orilla-video/sdk` **0.1.31** is Orilla's own ESM TypeScript client for Node.js 22 or later. It uses environment credentials to create and retrieve assets, manage playback, and integrate analytics and webhooks.

For a complete first integration, follow [Play your first video](/quickstart/), including processing checks and a working iframe. [Fundamentals](/fundamentals/) explains assets, playback IDs, and authorization.

## Install from npm

```sh
npm install @orilla-video/sdk
```

The [SDK on npm](https://www.npmjs.com/package/@orilla-video/sdk) includes TypeScript declarations and supports ESM on Node.js 22 or later. Open **API tokens** in your dashboard and expand **Connect your app with npm** to find your API URL.

## Build from source

From the Orilla repository root:

```sh
pnpm build:sdk
pnpm check:sdk
```

From your application:

```sh
pnpm add /path/to/repository/packages/sdk
```

## Configure the client in your backend

Store your environment's URL and token in server environment variables. The names in this example belong to your application; configure them with your installation's values.

Use the platform origin, such as `https://video.example.com`, as `ORILLA_API_URL`. Do not append `/video/v1`, `/v1`, or `/api`: the client adds the API and media route paths.

```ts
import { Orilla } from "@orilla-video/sdk";

const orilla = new Orilla({
  baseURL: process.env.ORILLA_API_URL!,
  tokenId: process.env.ORILLA_TOKEN_ID!,
  tokenSecret: process.env.ORILLA_TOKEN_SECRET!,
});
```

## Import a video

`sourceUrl` must point to a media file or [finite HLS VOD](/video/imports/) accessible to the server. Import is asynchronous: creating an asset does not mean it is ready for playback.

```ts
const sourceUrl = "https://your-media.example/video.mp4";

const asset = await orilla.assets.create({
  inputs: [{ url: sourceUrl }],
  playback_policies: ["signed"],
});

console.log(asset.id, asset.status);
```

Poll the status or process the ready event through a [webhook](/integrations/webhooks/). A signed policy requires your backend to generate playback tokens; it does not automatically provide a public link.

## Retrieve your content

```ts
const { data: assets } = await orilla.assets.list({ limit: 25 });

for (const asset of assets) {
  console.log(asset.id, asset.status);
}
```

The SDK provides pagination and additional resources. The [API reference](/reference/api/) describes the routes. See the TypeScript declarations in `packages/sdk/dist` after building for the full client contract.

:::caution[Credentials belong on the server]
Do not include `tokenSecret`, private keys, or administrative tokens in the browser bundle. Your backend controls authorization and gives the client only the information needed for playback.
:::

## Choose the next integration

| Task | Resource or guide |
| --- | --- |
| Video from the browser | `uploads.create` and [uploadFile](/integrations/uploads/) |
| Resumable text/audio attachments | [trackUploads.uploadText and uploadAudio](/integrations/uploads/) |
| Image overlays and test mode | [VOD options](/video/options/) |
| HLS and iframe for a window | [Clip modifiers](/video/clips/) |
| Thirteen metrics and groups | [data.metrics.comparison and insights](/data/comparisons/) |
| Operational series | [data.monitoring](/data/monitoring/) |
| Email, Slack, and PagerDuty | [data.notificationChannels](/data/notifications/) |
| Bytes and ingest; CSV export | [usage.retrieve and exportCSV](/usage/) |

## Pagination and failures

Lists preserve their envelope and are paginated explicitly with `page`/`limit`; they do not automatically traverse all pages. Individual queries and mutations return the resource; deletions resolve without a value.

HTTP errors are `OrillaAPIError`, with `status`, `type`, and `messages`. The default timeout is 30 seconds per request; you can pass `{ signal, timeoutMs }`. The SDK does not automatically retry mutations and rejects redirects. Preserve idempotency UUIDs and durable upload IDs to recover lost responses without duplicating resources.

Check [implementation status](/reference/status/) to validate your deployment.
