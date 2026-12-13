# Next.js App Router upload example

This single-uploader demo issues a 15-minute direct upload URL for one origin. Videos are public once processed. Use a dedicated test environment. The server holds the SDK token. The browser sends an independent uploader password and receives only an upload capability and public playback details.

Build the [SDK](../../packages/sdk/README.md) and [player](../../packages/player/README.md) in the repository root with `pnpm build:sdk` and `pnpm build:player`. From this directory run `npm ci --ignore-scripts` and `npm run build`. The local file dependencies are installed as packages. Reinstall after rebuilding either package.

For manual use, configure the server through a private environment or ignored `.env.local`. Set `APP_ORIGIN=http://127.0.0.1:3000`, `ORILLA_URL=http://127.0.0.1:18080`, `ORILLA_TOKEN_ID`, `ORILLA_TOKEN_SECRET` and an independent random `UPLOADER_PASS` of at least 32 characters. Use a token with video read and write access. Run `npm start` and visit the exact app origin. Never use a Core password as the uploader password. Before deploying a user-facing application, replace this shared demo password with your own session and per-user access checks, enforce limits and use HTTPS.

To verify against a disposable running `./orilla up` installation in this checkout, keep the example free of environment files and run `npm run smoke`. The test uses the root Playwright installation, Chromium and FFmpeg. It starts Next on loopback, checks denied requests, uploads a synthetic clip, waits for playback to advance and removes its asset. Tested with Node 22.23.1, Next 16.5.1 and React 19.3.0.

## License

[MIT](LICENSE). Third-party components retain their own licenses.
