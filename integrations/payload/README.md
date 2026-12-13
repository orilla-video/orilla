# Orilla video field for Payload v3

This private TypeScript development package adds a top-level text field and
a collection endpoint to a Payload application. Editors can choose an
existing video or upload a file, watch progress, check processing and
preview a playable video. Documents and drafts store only the asset ID.
Clearing it leaves the asset available to other documents. New uploads use
signed playback. An existing public playback ID stays public.

## Run the integration tests

From the Core root, use the root Node version and pnpm lockfile first.
The Payload package has its own Node version and npm lockfile. It uses the
local SDK and player builds. Installing it is optional for Core.

```sh
pnpm install --frozen-lockfile
pnpm build:sdk
pnpm build:player
cd integrations/payload
nvm use
npm ci --ignore-scripts --no-fund --no-audit
npm run typecheck
npm test
```

Verified with Node 26.13.1, npm 11.20.0, Payload and the SQLite adapter
3.96.0, SDK 0.1.31 and player 0.1.2. The default test uses temporary SQLite
with real Payload access checks and draft hooks. It supplies controlled SDK
responses for processing, denied access, an unexpected environment, failure,
publication, reload and reuse across two documents.

For a real upload, use only a **disposable** local checkout with a fresh
`./orilla up` installation and FFmpeg on the host. From this directory run
`ORILLA_PAYLOAD_DRILL=1 npm test`. This reads the installer's private
credentials, creates a temporary signing key and a synthetic video, saves
a draft, checks HLS authorization, publishes, reloads and removes the
reference. It then removes its own signing key and asset. The test invokes
the server handler directly and uses the SDK to upload bytes. It does not
drive a full Next.js Payload admin in a browser.

## Add the field

[Example collection](example/articles.ts) is the collection used in the
tests. Register both the field and endpoint in the same collection. In a
local Payload project, link this package and the two built Orilla packages,
ensure the admin can resolve `@orilla-video/payload-dev/client`, transpile
the package's TypeScript in your host and regenerate the Payload import map.
Use the same React instance for the admin and the player.

```ts
import { Orilla } from "@orilla-video/sdk";
import { orillaVideo } from "@orilla-video/payload-dev";
import type { CollectionConfig } from "payload";

const video = orillaVideo({
  collection: "articles",
  name: "featureVideo",
  label: "Feature video",
  origin: process.env.PAYLOAD_ADMIN_ORIGIN!,
  environmentId: process.env.ORILLA_ENVIRONMENT_ID!,
  core: new Orilla({
    baseURL: process.env.ORILLA_URL!,
    tokenId: process.env.ORILLA_TOKEN_ID!,
    tokenSecret: process.env.ORILLA_TOKEN_SECRET!,
  }),
  signingKey: {
    id: process.env.ORILLA_SIGNING_KEY_ID!,
    private_key: process.env.ORILLA_PRIVATE_KEY!,
  },
  canUse: ({ user }) =>
    user?.collection === "users" &&
    String(user.id) === process.env.VIDEO_EDITOR_USER_ID,
});

export const Articles: CollectionConfig = {
  slug: "articles",
  versions: { drafts: true },
  fields: [{ type: "text", name: "title" }, video.field],
  endpoints: [video.endpoint],
};
```

Keep this configuration on the server. Supply the exact admin origin
including any port and without a trailing slash. Use a dedicated token with
video read/write permissions and a signing key for that same environment.
The Core URL must be reachable from both the browser and the Payload server.
Use HTTPS outside loopback development. Never put private values in public
environment variables or field props.

The example grant allows one specific Payload user to access the **entire**
configured video library. Replace it with an explicit editorial policy.
Apply the host's normal collection and field access rules as well. For
existing documents the endpoint requires read and update rights. For a new
document it requires create rights. All library operations verify the Core
token's environment. The server derives playback IDs from the selected
asset, never from a browser-provided signing request.

A draft may reference a processing or failed video. Publishing requires
a ready asset. The server checks associations in a before-change hook,
including draft saves. A save never issues another upload. Refresh an
expired preview to request a new five-minute link. No playback ID means
no preview. Upload capabilities last fifteen minutes. Abandoned uploads
and unreferenced assets remain subject to Core's normal lifecycle.

## License

[MIT](LICENSE). Third-party components retain their own licenses.
