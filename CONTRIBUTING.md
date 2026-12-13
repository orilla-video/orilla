# Working on Orilla Core

Use English for user-facing text, errors, documentation and commit messages. Keep changes small and preserve IDs, schema compatibility, authorization and public API contracts. Include a regression test and describe any data or deployment impact.

Contribute only work you have the right to share under the [license for the affected component](docs/licenses.md). Preserve attribution and document the origin and license of new dependencies, media and fonts. Keep the [trademark policy](TRADEMARKS.md) in mind when adding artwork.

## Native development

Use Node 22.23.1, pnpm 11.26.0 and FFmpeg/FFprobe with libx264 and AAC. PostgreSQL and SeaweedFS can run under Podman or Docker. Work in a dedicated checkout with disposable volumes and free loopback ports 5548, 8338, 4321 and 5178. Clear inherited database, storage, SMTP, proxy and administration variables. Processes read the environment first, then `.local/runtime.json`.

```sh
pnpm install --frozen-lockfile
pnpm setup:local
podman-compose --env-file .local/compose.env -p orilla-dev up -d
# Wait for both services.
pnpm migrate
pnpm bootstrap
pnpm bootstrap:dashboard
```

Choose a unique project name. Docker users can substitute `docker compose` for `podman-compose`. Run the bootstrap commands once per new development workspace. The first creates a new workspace on every call. The standalone launcher manages its own installation and needs neither command.

Run `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:webhooks` and `pnpm dev:web` in separate terminals. Sign in at http://127.0.0.1:5178 using `.local/dashboard-admin.json`. See [environment settings](.env.example). Run `pnpm migrate` after changing the dashboard origin to refresh the bucket CORS policy.

## Boundaries

Dashboard features live under `apps/web/src`. Keep browser imports free of server modules and use shared contracts. API handlers in `apps/api/src/modules` enforce environment access. Queue registration and jobs live in `apps/worker/src`. Core owns the SQL schema, identities, storage and admission checks. Media processing lives under `packages/media`. Keep the optional managed mode explicit. Test denied customer mutations, installation identity, idempotency and allocation revisions alongside standalone behavior.

## Documentation and website

The [website](https://github.com/orilla-video/site) and [documentation](https://github.com/orilla-video/docs) have their own repositories, dependencies and builds. Submit changes to the [guides](https://orilla-docs.orbicloud.app/) in the documentation repository. Keep Core setup and recovery instructions alongside the code here.

When you change a public API route or schema, run `pnpm docs:sync-api` from the Core root. Review `docs/openapi.json` for contract changes and installation-specific values. Include the updated schema with your Core changes. The [documentation workflow](https://github.com/orilla-video/docs/actions/workflows/sync-api.yml) checks Core hourly, builds the guides when the schema changes and commits the verified snapshot with its Core revision. Submit changes to written guides separately.

## Verification

Stop all native application processes for Vitest. Keep the isolated development database and object store running. Tests create and drop databases, write objects, bind ports and run FFmpeg. Never target shared data.

```sh
pnpm build:sdk
pnpm build:player
pnpm typecheck
pnpm check:architecture
pnpm format:check
pnpm build:server
pnpm build:web
pnpm build:embed
pnpm check:sdk
pnpm check:player
pnpm docs:sync-api
pnpm exec playwright install chromium
pnpm test
pnpm verify:standalone
```

The standalone verifier requires a local engine, Compose v2, OpenSSL, curl, FFmpeg and Chromium. It owns temporary checkouts, ports and data. Review its sanitized report under `.local/standalone-*/report.json`. With a compatible older revision in a local Git history, `pnpm verify:standalone --upgrade-from <commit>` runs the old application and schema with today's installer, then updates them using the same volumes.

For native browser tests start the dashboard. Run `pnpm test:e2e tests/e2e/redesign.spec.ts` to check navigation, sign-in controls and local playback. These tests use [sample media](tests/fixtures/media/SOURCES.md) and mock the API. The optional public navigation test also needs local previews of the website on port 5180 and the documentation on port 5181. Enable it with `VERIFY_PUBLIC_SITES=1` after building both sites in their own checkouts.

Run `pnpm test:e2e tests/e2e/password-recovery.spec.ts` and `pnpm test:e2e tests/e2e/account-mfa.spec.ts` separately while the native API is stopped. They own port 4321 and close their database pools. Restart API and worker for `pnpm test:e2e tests/e2e/video.spec.ts tests/e2e/dashboard.spec.ts`. Review other specifications for their own server fixtures before combining runs. Keep screenshots, traces and logs private.
