# Orilla Core

Run a video library on your own infrastructure. Upload or import video, encode it with FFmpeg, and deliver adaptive HLS through public or signed playback links. The dashboard includes teams, environment quotas, usage, analytics, clips and webhooks. Standalone administration is the default. You can run Core without an external account.

**Beta** · [Documentation](https://orilla-docs.orbicloud.app/) · [Release notes](https://github.com/orilla-video/orilla/releases) · [Report a bug](https://github.com/orilla-video/orilla/issues/new/choose)

## Orilla Core in 45 seconds

Upload an MP4, switch to 1080p, copy the iframe into a web page and check the views in the dashboard.

[![Watch the Orilla Core demo. The video library shows five ready videos and the Upload video button.](docs/media/orilla-product-demo.jpg)](docs/media/orilla-product-demo-45s.mp4?raw=true)

[Watch the demo](docs/media/orilla-product-demo-45s.mp4?raw=true) (45 s, silent MP4) · [Follow the steps](docs/product-demo.md) · [Tour the dashboard](docs/demo.md)

For a longer example with a looping preview and signed playback, [watch Behind Play](docs/media/orilla-overview.mp4?raw=true), [read the timed guide](docs/overview.md) or [build the course example](docs/course.md).

## Run locally

Start in a clean copy on a Unix host with a local Docker engine, Compose v2, a POSIX shell, curl, OpenSSL and standard command-line utilities. The first build downloads public images and packages. The application, database, object storage and media tools run in containers.

```sh
git clone https://github.com/orilla-video/orilla.git
cd orilla
./orilla up
```

1. Open [the dashboard](http://127.0.0.1:18080). Read the initial email and password privately in `.local/orilla/credentials.json`. Change your password in **My account**. Keep the entire directory private. It also holds API credentials.
2. Choose the **Primary** environment. In **Video library**, select **Upload video** and choose a short MP4. Wait for **Ready**, open the video and press play.
3. Try `./orilla stop` and `./orilla start`. Your data stays in named volumes. Check `./orilla status`, `./orilla doctor` or `./orilla logs` if a service fails.

The browser needs both loopback origins, including the upload gateway at `http://127.0.0.1:18338`. To choose ports **before first use**, run `ORILLA_PORT=28080 ORILLA_S3_PORT=28338 ./orilla up`. The launcher remembers them. Use the same directory, user and engine for later commands.

This setup targets one local machine. It provides no TLS, outbound email configuration, redundancy or offsite storage. Configure quotas before admitting users. Transcoding requires CPU, temporary disk and enough persistent storage for sources and renditions.

## Connect your app with npm

| Package | Use it for | Install |
| --- | --- | --- |
| [@orilla-video/sdk](https://www.npmjs.com/package/@orilla-video/sdk) | [Node.js 22+ backend](packages/sdk/README.md) · uploads, playback access and analytics | `npm install @orilla-video/sdk` |
| [@orilla-video/player](https://www.npmjs.com/package/@orilla-video/player) | [React 19 or HTML](packages/player/README.md) · adaptive video playback | `npm install @orilla-video/player` |

Open **API tokens** in the dashboard to find your installation URL and create a token for the selected environment. Keep the token ID and secret on your server. Pass only playback details to the browser. The [Next.js example](examples/next/README.md) and [Payload integration](integrations/payload/README.md) install both packages directly from npm.

## Update and recover

Drain active jobs and create a [cold backup](docs/recovery.md). Keep the matching source, images and separate key material. Rehearse recovery into a fresh copy. To upgrade, replace the source in place, keeping private state and volumes, then run `./orilla up`. It rebuilds and applies migrations. Check login, permissions and existing video playback before accepting new uploads.

## Explore

- [Troubleshooting and tested environment](docs/troubleshooting.md) · [Deployment with custom domains](https://orilla-docs.orbicloud.app/deployment/)
- [API reference on your installation](http://127.0.0.1:18080/docs) · [SDK](packages/sdk/README.md) · [Player](packages/player/README.md)
- [Next.js example](examples/next/README.md) · [Payload CMS field](integrations/payload/README.md)
- [Guides and API reference](https://orilla-docs.orbicloud.app/) · [Documentation source](https://github.com/orilla-video/docs) · [Website source](https://github.com/orilla-video/site)
- [Development and verification](CONTRIBUTING.md) · [Roadmap](ROADMAP.md) · [Security](SECURITY.md)

## Licensing

Orilla Core is licensed under [AGPL-3.0-only](LICENSE). The [SDK](packages/sdk/LICENSE), [player](packages/player/LICENSE), [Next.js example](examples/next/LICENSE) and [Payload integration](integrations/payload/LICENSE) use MIT. The [Orilla marks](TRADEMARKS.md) are reserved. See the [license inventory](docs/licenses.md) for scope, exceptions and third-party notices.

---

<a href='https://ko-fi.com/V7V3AHGKZ' target='_blank'><img height='36' style='border:0px;height:36px;' src='https://storage.ko-fi.com/cdn/kofi5.png?v=6' border='0' alt='Buy Me a Coffee at ko-fi.com' /></a>
