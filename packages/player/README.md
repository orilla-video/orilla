# Orilla Player

Add Orilla video playback to your application with a React component or an HTML custom element. The player supports adaptive HLS, quality selection, subtitles, chapters, timeline previews, and multiple audio tracks.

Use playback URLs from your Orilla installation. Your backend handles access control and supplies public or signed URLs to the player.

## Installation

```sh
npm install @orilla-video/player
```

The React component requires **React 19** and **React DOM 19**. If your application does not already have them:

```sh
npm install react@^19 react-dom@^19
```

The HTML custom element includes its React runtime and styles.

## React quick start

Import the component and its stylesheet:

```tsx
import { OrillaPlayer, type Playback } from "@orilla-video/player";
import "@orilla-video/player/style.css";

const playback: Playback = {
  playbackId: "YOUR_PLAYBACK_ID",
  url: "https://your-orilla.example.com/stream/YOUR_PLAYBACK_ID.m3u8",
};

export function Video() {
  return <OrillaPlayer descriptor={playback} />;
}
```

Replace the playback ID and URL with those of a ready video. The `url` must point to an HLS manifest, not a video webpage or an iframe.

### Posters, previews, and tracks

The `descriptor` describes the video and its playback URLs. Add optional fields when your backend provides them:

| Field               | Purpose                                                   |
| ------------------- | --------------------------------------------------------- |
| `playbackId`        | Required. Stable playback ID for this video.              |
| `url`               | Required. The HLS manifest URL.                           |
| `posterUrl`         | Poster image shown before playback.                       |
| `fallbackPosterUrl` | Alternate image if the poster cannot load.                |
| `storyboardUrl`     | Storyboard metadata for timeline previews.                |
| `textTracks`        | Subtitle and chapter tracks.                              |
| `audioTracks`       | Audio track IDs, names, and languages.                    |
| `expiresAt`         | ISO date and time when temporary playback access expires. |
| `analytics`         | Options for your Orilla analytics collector.              |

Use the exported `Playback` type for the full shape. Keep the descriptor object stable between renders, updating it when the video or its URLs change. Keep the same `playbackId` when renewing access to the same video; use a new ID when switching videos.

### Fit a container

By default, the player uses an inline layout. Use `layout="fill"` inside a container with a defined height to fill that space:

```tsx
<div style={{ height: 480 }}>
  <OrillaPlayer descriptor={playback} layout="fill" />
</div>
```

### React props

| Prop              | Description                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `descriptor`      | Required. The `Playback` object.                                                                                  |
| `layout`          | `"inline"` (default) or `"fill"`.                                                                                 |
| `renew`           | Async callback that obtains fresh URLs. Return `true` after updating the descriptor, or `false` if renewal fails. |
| `onTimeChange`    | Receives the current playback position in seconds.                                                                |
| `onMediaReady`    | Receives the underlying `HTMLVideoElement`, and `null` on cleanup.                                                |
| `onPlaybackError` | Called when loading or playback fails.                                                                            |
| `analytics`       | Analytics configuration, or `false` to disable collection for this player.                                        |

## Signed URLs and renewal

Create signed URLs on your backend with the [Orilla SDK](https://www.npmjs.com/package/@orilla-video/sdk). The player receives those URLs and an `expiresAt` value; it does not need an API token or a signing key.

For videos with expiring access, provide a `renew` callback:

```tsx
import { useCallback, useState } from "react";
import { OrillaPlayer, type Playback } from "@orilla-video/player";
import "@orilla-video/player/style.css";

export function PrivateVideo({
  initialPlayback,
}: {
  initialPlayback: Playback;
}) {
  const [playback, setPlayback] = useState(initialPlayback);
  const playbackId = initialPlayback.playbackId;

  const renew = useCallback(async () => {
    try {
      const response = await fetch(
        `/api/videos/${encodeURIComponent(playbackId)}/playback`,
      );
      if (!response.ok) return false;

      const next: Playback = await response.json();
      setPlayback(next);
      return true;
    } catch {
      return false;
    }
  }, [playbackId]);

  return <OrillaPlayer descriptor={playback} renew={renew} />;
}
```

Implement `/api/videos/:playbackId/playback` in your application backend. It should check the viewer's access and return a fresh `Playback` descriptor for the same video, including its new expiry. The player preserves playback position when renewing that video's URLs.

## HTML custom element

In a browser entry point processed by your bundler, import:

```ts
import "@orilla-video/player/element";
```

Then use the element in your page:

```html
<orilla-player
  playback-id="YOUR_PLAYBACK_ID"
  src="https://your-orilla.example.com/stream/YOUR_PLAYBACK_ID.m3u8"
  poster="https://your-orilla.example.com/image/YOUR_PLAYBACK_ID/thumbnail.jpg"
></orilla-player>
```

The element isolates its styles with Shadow DOM; you do not need to import the React stylesheet. Load the element entry point only in the browser. For server rendering, use the React entry point.

You can also assign the complete `Playback` object to the element's `descriptor` property. That property takes precedence over attributes. Set it to `undefined` to use attributes again.

### Events and controls

```ts
await customElements.whenDefined("orilla-player");

const player = document.querySelector("orilla-player")!;

player.addEventListener("timeupdate", () => {
  console.log(player.currentTime);
});
```

The element provides `play()`, `pause()`, `currentTime`, `volume` (0–1), `muted`, and `playbackRate`, plus read-only `paused` and `duration` properties. Wait for `loadedmetadata` before setting playback position. `play()` returns a promise and can be rejected by browser autoplay restrictions.

Events include `loadedmetadata`, `play`, `pause`, `ended`, `timeupdate`, `volumechange`, `ratechange`, `seeking`, `seeked`, and `error`.

For temporary URLs, set `expires-at` or `descriptor.expiresAt` and listen for `orilla-renew-request`. Fetch fresh access from your backend and assign the new descriptor.

### Use without a bundler

Copy the entire `node_modules/@orilla-video/player/element/` directory to your web server and load its entry file:

```html
<script type="module" src="/player/orilla-player.js"></script>
```

Keep the adjacent JavaScript files with the entry file; the player loads them as needed. Serve the files over HTTP(S).

## Analytics

When your backend includes an active Orilla collection key in the descriptor's `analytics` field, the player sends playback events to that collector. Collection keys are public and do not grant access to analytics reports.

To disable collection for a React player:

```tsx
<OrillaPlayer descriptor={playback} analytics={false} />
```

For HTML, use the `analytics-disabled` attribute or set `analyticsDisabled = true`. The player respects Do Not Track and disables analytics cookies. A collector outage does not prevent video playback.

<a id="iframe-alojado"></a>

## Hosted iframe

For a simple embed, copy the iframe from **Share & embed** in the Orilla dashboard. This option does not require installing the player package:

```html
<iframe
  src="https://your-orilla.example.com/embed/YOUR_PLAYBACK_ID"
  title="Video"
  allow="autoplay; fullscreen; picture-in-picture"
  allowfullscreen
  style="width:100%;aspect-ratio:16/9;border:0"
></iframe>
```

For private videos, use the signed iframe URL generated by your backend or dashboard. See the player guide (see `apps/docs/src/content/docs/reproductor.md` in the Core source) for embedding options.

## Troubleshooting

| Symptom                                        | Check                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| The video does not load                        | Confirm that processing is complete and the HLS URL is valid.              |
| Playback stops when access expires             | Supply `expiresAt` and a renewal callback, or refresh the HTML descriptor. |
| The browser reports a CORS error               | Allow your application's origin on the media server.                       |
| The React player has no styling                | Import `@orilla-video/player/style.css`.                                   |
| A custom element fails during server rendering | Import the `/element` entry point only in browser code.                    |

The player supports video on demand. Live streaming and DRM are not included. Manual quality selection depends on the playback engine; browsers using native HLS choose quality themselves. Browser features such as autoplay, fullscreen, and picture-in-picture depend on the device and browser.

## Documentation

- Player guide (see `apps/docs/src/content/docs/reproductor.md` in the Core source)
- Signed playback (see `apps/docs/src/content/docs/seguridad.md` in the Core source)
- First video tutorial (see `apps/docs/src/content/docs/quickstart.mdx` in the Core source)
- [Orilla SDK](https://www.npmjs.com/package/@orilla-video/sdk)

## License

[MIT](LICENSE). Third-party components retain their own licenses.
