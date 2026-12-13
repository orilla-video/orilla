# Orilla SDK

The TypeScript client for the Orilla Video API (see `apps/docs/src/content/docs/index.mdx` in the Core source). Import videos, create upload URLs, manage playback access, and query video analytics from your backend.

Requires **Node.js 22 or later**. Includes TypeScript declarations and uses ES modules.

## Installation

```sh
npm install @orilla-video/sdk
```

You need an Orilla installation and an API token for the environment you want to use. Create a token in the dashboard under **API tokens**.

## Connect to Orilla

Set these environment variables on your server:

```dotenv
ORILLA_API_URL=https://your-orilla.example.com
ORILLA_TOKEN_ID=your-token-id
ORILLA_TOKEN_SECRET=your-token-secret
```

Use the origin of your Orilla installation for `ORILLA_API_URL`, without adding `/api`, `/v1`, or `/video/v1`.

```ts
import { Orilla } from "@orilla-video/sdk";

const client = new Orilla({
  baseURL: process.env.ORILLA_API_URL!,
  tokenId: process.env.ORILLA_TOKEN_ID!,
  tokenSecret: process.env.ORILLA_TOKEN_SECRET!,
});
```

Keep this client and its credentials on your backend. Browser uploads use the separate helper shown below.

## Import a video

Give Orilla a direct URL to a video file or a supported HLS VOD source:

```ts
const asset = await client.assets.create({
  inputs: [{ url: "https://media.example.com/introduction.mp4" }],
  playback_policies: ["public"],
  meta: { title: "Introduction" },
});

console.log(asset.id, asset.status);
```

Importing starts a processing job. Wait for the asset's status to become `ready` before playing it. You can check with `client.assets.retrieve(asset.id)` or handle the `video.asset.ready` webhook.

This example creates public playback access. Use a `signed` policy for videos that require temporary access.

## List and manage videos

```ts
const page = await client.assets.list({ page: 1, limit: 25 });

for (const asset of page.data) {
  console.log(asset.id, asset.status);
}

const asset = await client.assets.retrieve("ASSET_ID");
await client.assets.update(asset.id, { meta: { title: "Updated title" } });
```

Single-resource calls return the resource directly. List calls return an object with a `data` array and any pagination metadata supplied by the API. Request the next page explicitly; `assets.list()` does not fetch every page automatically.

To delete an asset, call `client.assets.delete(assetId)`. Successful deletions return no value.

## Upload a file from your application

First, create an upload URL on your backend using the client above:

```ts
const upload = await client.uploads.create({
  cors_origin: "https://app.example.com",
  new_asset_settings: {
    playback_policies: ["public"],
    meta: { title: "User upload" },
  },
});

// Return upload.url to your frontend and store upload.id on your backend.
```

In your frontend, pass that URL and the selected file to the upload helper:

```ts
import { uploadFile } from "@orilla-video/sdk/upload";

export async function uploadVideo(uploadURL: string, file: File) {
  await uploadFile(uploadURL, file, {
    onProgress(bytes, total) {
      console.log(`${Math.round((bytes / total) * 100)}% uploaded`);
    },
  });
}
```

The helper uploads in chunks and resumes from the server's accepted offset when called again with the same URL and identical file. It needs only the upload URL, so your API token stays on the server.

After upload completion, retrieve the upload on your backend:

```ts
const session = await client.uploads.retrieve(upload.id);

if (session.asset_id) {
  const asset = await client.assets.retrieve(session.asset_id);
  console.log(asset.id, asset.status);
}
```

Uploading and video processing are separate steps. Wait for the asset to be ready before offering playback. If you allow users to resume an upload, make sure they select the original file.

## Generate playback URLs

For a ready asset with a public playback ID:

```ts
const hlsURL = client.media.hlsURL("PUBLIC_PLAYBACK_ID");
const iframeURL = client.media.embedURL("PUBLIC_PLAYBACK_ID");
```

For a signed playback ID, create a token on your backend using a previously saved signing key:

```ts
import { signPlaybackToken } from "@orilla-video/sdk";

const token = await signPlaybackToken(
  "SIGNED_PLAYBACK_ID",
  {
    id: process.env.ORILLA_SIGNING_KEY_ID!,
    private_key: process.env.ORILLA_SIGNING_PRIVATE_KEY!,
  },
  { expiresIn: 3600 },
);

const hlsURL = client.media.hlsURL("SIGNED_PLAYBACK_ID", token);
const iframeURL = client.media.embedURL("SIGNED_PLAYBACK_ID", token);
```

`expiresIn` is in seconds. Send the playback URLs to your frontend; keep the signing key on the server. Private thumbnails and storyboards need their own tokens, using audiences `t` and `s` respectively.

Use these URLs with [Orilla Player](https://www.npmjs.com/package/@orilla-video/player) or your application's HLS player. See signed playback (see `apps/docs/src/content/docs/seguridad.md` in the Core source) for token setup.

## Verify webhooks

Use the original request bytes and the `Mux-Signature` header. The webhook secret is the `signing_secret` returned when you create the webhook endpoint.

```ts
import { unwrapWebhook } from "@orilla-video/sdk/webhooks";

export async function verifyOrillaWebhook(request: Request) {
  const body = new Uint8Array(await request.arrayBuffer());

  return unwrapWebhook(
    body,
    request.headers.get("mux-signature") ?? "",
    process.env.ORILLA_WEBHOOK_SECRET!,
  );
}
```

The helper verifies the signature and parses the event. Invalid deliveries throw `WebhookVerificationError`, which has a `code` such as `invalid_signature` or `stale_timestamp`.

In your request handler, limit the request body before reading it, return a non-success response when verification fails, and process each `event.id` only once. Verify the raw body before parsing JSON; parsing and reserializing it can change the signed bytes.

## Errors and timeouts

```ts
import { OrillaAPIError } from "@orilla-video/sdk";

try {
  await client.assets.retrieve("ASSET_ID", { timeoutMs: 10_000 });
} catch (error) {
  if (error instanceof OrillaAPIError) {
    console.error(error.status, error.type, error.messages);
  } else {
    throw error;
  }
}
```

API requests default to a 30-second timeout. Set `timeoutMs` in the client configuration to change the default, or pass `timeoutMs` and an `AbortSignal` to an individual request. Network, timeout, and cancellation errors retain their original types. The client does not automatically retry requests.

## API overview

| Resource                      | Use it to                                                      |
| ----------------------------- | -------------------------------------------------------------- |
| `client.assets`               | Import and manage videos, playback IDs, tracks, and downloads. |
| `client.uploads`              | Create, retrieve, list, and cancel direct uploads.             |
| `client.trackUploads`         | Upload and resume subtitle, chapter, and audio files.          |
| `client.signingKeys`          | Manage keys used to sign playback tokens.                      |
| `client.playbackRestrictions` | Configure referrer and user-agent restrictions.                |
| `client.webhooks`             | Manage webhook endpoints and verify deliveries.                |
| `client.data`                 | Query playback analytics, monitoring, alerts, and engagement.  |
| `client.usage`                | Query usage and export usage CSV files.                        |
| `client.media`                | Build playback, thumbnail, storyboard, and download URLs.      |

The SDK connects to your Orilla installation. Available operations depend on your server version and the API token's permissions.

## Documentation

- First video tutorial (see `apps/docs/src/content/docs/quickstart.mdx` in the Core source)
- SDK guide (see `apps/docs/src/content/docs/integraciones/sdk.md` in the Core source)
- API reference (see `apps/docs/src/content/docs/referencia/api.mdx` in the Core source)
- Uploads (see `apps/docs/src/content/docs/integraciones/subidas.md` in the Core source)
- Webhooks (see `apps/docs/src/content/docs/integraciones/webhooks.md` in the Core source)
- [Orilla Player](https://www.npmjs.com/package/@orilla-video/player)

## License

[MIT](LICENSE). Third-party components retain their own licenses.
